import Foundation
import HealthKit
import WebKit

final class PaceHealthKitBridge: NSObject, WKScriptMessageHandler {
    private let store = HKHealthStore()
    private weak var webView: WKWebView?

    init(webView: WKWebView) { self.webView = webView; super.init() }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "paceHealthKit",
              let body = message.body as? [String: Any],
              body["action"] as? String == "requestAuthorizationAndSync" else { return }
        requestAuthorizationAndSync()
    }

    private func requestAuthorizationAndSync() {
        guard HKHealthStore.isHealthDataAvailable() else {
            send(["ok": false, "status": "unavailable", "error": "Apple Santé est indisponible sur cet appareil."])
            return
        }
        let readTypes: Set<HKObjectType> = [
            HKObjectType.quantityType(forIdentifier: .stepCount),
            HKObjectType.quantityType(forIdentifier: .activeEnergyBurned),
            HKObjectType.quantityType(forIdentifier: .distanceWalkingRunning),
            HKObjectType.quantityType(forIdentifier: .heartRate),
            HKObjectType.quantityType(forIdentifier: .restingHeartRate),
            HKObjectType.quantityType(forIdentifier: .bodyMass),
            HKObjectType.quantityType(forIdentifier: .bodyFatPercentage),
            HKObjectType.categoryType(forIdentifier: .sleepAnalysis),
            HKObjectType.workoutType()
        ].compactMap { $0 }
        store.requestAuthorization(toShare: [], read: readTypes) { [weak self] success, error in
            guard let self else { return }
            if let error { self.send(["ok": false, "status": "authorization_error", "error": error.localizedDescription]); return }
            guard success else { self.send(["ok": false, "status": "permission_missing"]); return }
            self.syncRecentData()
        }
    }

    private func syncRecentData() {
        let end = Date()
        let start = Calendar.current.date(byAdding: .day, value: -7, to: end) ?? end.addingTimeInterval(-7 * 86400)
        let quantityTypes: [(HKQuantityTypeIdentifier, String, HKUnit)] = [
            (.stepCount, "steps", HKUnit.count()),
            (.activeEnergyBurned, "kcal_active", HKUnit.kilocalorie()),
            (.distanceWalkingRunning, "distance_m", HKUnit.meter()),
            (.heartRate, "heart_rate", HKUnit.count().unitDivided(by: .minute())),
            (.restingHeartRate, "resting_heart_rate", HKUnit.count().unitDivided(by: .minute())),
            (.bodyMass, "weight_kg", HKUnit.gramUnit(with: .kilo)),
            (.bodyFatPercentage, "body_fat_pct", HKUnit.percent())
        ]
        let serial = DispatchQueue(label: "com.paceos.healthkit.samples")
        var samples: [[String: Any]] = []
        var queryError: String?
        let append: (HKSample, String, Double) -> Void = { sample, type, value in
            guard value.isFinite else { return }
            serial.sync {
                samples.append(["ts": ISO8601DateFormatter().string(from: sample.endDate),
                    "type": type, "value": value, "source": "apple_health",
                    "source_id": sample.sourceRevision.source.bundleIdentifier,
                    "external_id": sample.uuid.uuidString])
            }
        }
        let recordError: (Error) -> Void = { error in serial.sync { if queryError == nil { queryError = error.localizedDescription } } }
        let group = DispatchGroup()
        let predicate = HKQuery.predicateForSamples(withStart: start, end: end, options: .strictStartDate)
        for (identifier, paceType, unit) in quantityTypes {
            guard let qtype = HKObjectType.quantityType(forIdentifier: identifier) else { continue }
            group.enter()
            store.execute(HKSampleQuery(sampleType: qtype, predicate: predicate, limit: HKObjectQueryNoLimit,
                sortDescriptors: [NSSortDescriptor(key: HKSampleSortIdentifierStartDate, ascending: true)]) { _, results, error in
                    defer { group.leave() }
                    if let error { recordError(error); return }
                    for case let sample as HKQuantitySample in results ?? [] {
                        append(sample, paceType, sample.quantity.doubleValue(for: unit))
                    }
                })
        }
        if let sleepType = HKObjectType.categoryType(forIdentifier: .sleepAnalysis) {
            group.enter()
            store.execute(HKSampleQuery(sampleType: sleepType, predicate: predicate, limit: HKObjectQueryNoLimit,
                sortDescriptors: [NSSortDescriptor(key: HKSampleSortIdentifierStartDate, ascending: true)]) { _, results, error in
                    defer { group.leave() }
                    if let error { recordError(error); return }
                    for case let sample as HKCategorySample in results ?? [] {
                        if sample.value == HKCategoryValueSleepAnalysis.inBed.rawValue || sample.value == HKCategoryValueSleepAnalysis.awake.rawValue { continue }
                        append(sample, "sleep_min", sample.endDate.timeIntervalSince(sample.startDate) / 60)
                    }
                })
        }
        group.enter()
        store.execute(HKSampleQuery(sampleType: HKObjectType.workoutType(), predicate: predicate, limit: HKObjectQueryNoLimit,
            sortDescriptors: [NSSortDescriptor(key: HKSampleSortIdentifierStartDate, ascending: true)]) { _, results, error in
                defer { group.leave() }
                if let error { recordError(error); return }
                for case let workout as HKWorkout in results ?? [] { append(workout, "exercise_duration_min", workout.duration / 60) }
            })
        group.notify(queue: .main) { [weak self] in
            let result = serial.sync { (samples, queryError) }
            if let error = result.1 { self?.send(["ok": false, "status": "read_error", "error": error]) }
            else { self?.send(["ok": true, "status": "synced", "samples": result.0]) }
        }
    }

    private func send(_ payload: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        let escaped = json.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
        webView?.evaluateJavaScript("window.PaceAppleHealth && window.PaceAppleHealth._receive(JSON.parse('\(escaped)'))")
    }
}
