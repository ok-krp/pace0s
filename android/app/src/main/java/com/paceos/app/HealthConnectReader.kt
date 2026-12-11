package com.paceos.app

import android.content.Context
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.permission.HealthPermission
import androidx.health.connect.client.records.ActiveCaloriesBurnedRecord
import androidx.health.connect.client.records.BasalMetabolicRateRecord
import androidx.health.connect.client.records.BodyFatRecord
import androidx.health.connect.client.records.BodyWaterMassRecord
import androidx.health.connect.client.records.BoneMassRecord
import androidx.health.connect.client.records.HeightRecord
import androidx.health.connect.client.records.LeanBodyMassRecord
import androidx.health.connect.client.records.DistanceRecord
import androidx.health.connect.client.records.ExerciseSessionRecord
import androidx.health.connect.client.records.HeartRateRecord
import androidx.health.connect.client.records.RestingHeartRateRecord
import androidx.health.connect.client.records.SleepSessionRecord
import androidx.health.connect.client.records.StepsRecord
import androidx.health.connect.client.records.TotalCaloriesBurnedRecord
import androidx.health.connect.client.records.WeightRecord
import androidx.health.connect.client.request.AggregateRequest
import androidx.health.connect.client.request.ReadRecordsRequest
import androidx.health.connect.client.time.TimeRangeFilter
import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.temporal.ChronoUnit
import org.json.JSONArray
import org.json.JSONObject

class HealthConnectReader(context: Context) {
    private val client = HealthConnectClient.getOrCreate(context)

    companion object {
        val READ_PERMISSIONS = setOf(
            HealthPermission.getReadPermission(StepsRecord::class),
            HealthPermission.getReadPermission(ActiveCaloriesBurnedRecord::class),
            HealthPermission.getReadPermission(TotalCaloriesBurnedRecord::class),
            HealthPermission.getReadPermission(DistanceRecord::class),
            HealthPermission.getReadPermission(HeartRateRecord::class),
            HealthPermission.getReadPermission(RestingHeartRateRecord::class),
            HealthPermission.getReadPermission(SleepSessionRecord::class),
            HealthPermission.getReadPermission(ExerciseSessionRecord::class),
            HealthPermission.getReadPermission(WeightRecord::class),
            HealthPermission.getReadPermission(BodyFatRecord::class),
            HealthPermission.getReadPermission(BodyWaterMassRecord::class),
            HealthPermission.getReadPermission(BoneMassRecord::class),
            HealthPermission.getReadPermission(LeanBodyMassRecord::class),
            HealthPermission.getReadPermission(HeightRecord::class),
            HealthPermission.getReadPermission(BasalMetabolicRateRecord::class),
        )
        val BACKGROUND_READ_PERMISSION = HealthPermission.PERMISSION_READ_HEALTH_DATA_IN_BACKGROUND
    }

    suspend fun read(days: Long = 7): JSONObject {
        val zone = ZoneId.systemDefault()
        val now = ZonedDateTime.now(zone)
        val out = JSONArray()

        for (offset in 0 until days) {
            val dayStart = now.minusDays(offset).with(LocalTime.MIDNIGHT)
            val rangeEnd = if (offset == 0L) now else dayStart.plusDays(1)
            val range = TimeRangeFilter.between(dayStart.toInstant(), rangeEnd.toInstant())
            val aggregateTimestamp = dayStart.toInstant()
            val dayKey = dayStart.toLocalDate().toString()
            val aggregate = client.aggregate(AggregateRequest(
                metrics = setOf(
                    StepsRecord.COUNT_TOTAL,
                    ActiveCaloriesBurnedRecord.ACTIVE_CALORIES_TOTAL,
                    TotalCaloriesBurnedRecord.ENERGY_TOTAL,
                    DistanceRecord.DISTANCE_TOTAL,
                ),
                timeRangeFilter = range,
            ))
            aggregate[StepsRecord.COUNT_TOTAL]?.let { add(out, aggregateTimestamp, "steps", it.toDouble(), "health_connect", "daily:steps:$dayKey") }
            aggregate[ActiveCaloriesBurnedRecord.ACTIVE_CALORIES_TOTAL]?.let { add(out, aggregateTimestamp, "kcal_active", it.inKilocalories, "health_connect", "daily:kcal_active:$dayKey") }
            aggregate[TotalCaloriesBurnedRecord.ENERGY_TOTAL]?.let { add(out, aggregateTimestamp, "kcal_total", it.inKilocalories, "health_connect", "daily:kcal_total:$dayKey") }
            aggregate[DistanceRecord.DISTANCE_TOTAL]?.let { add(out, aggregateTimestamp, "distance_m", it.inMeters, "health_connect", "daily:distance_m:$dayKey") }
        }

        val historyRange = TimeRangeFilter.between(now.minusDays(days).toInstant(), now.toInstant())
        client.readRecords(ReadRecordsRequest(HeartRateRecord::class, historyRange)).records.forEach { record ->
            record.samples.forEach { sample -> add(out, sample.time, "heart_rate", sample.beatsPerMinute.toDouble(), origin(record), "heart_rate:${recordId(record)}:${sample.time.toEpochMilli()}") }
        }
        client.readRecords(ReadRecordsRequest(RestingHeartRateRecord::class, historyRange)).records.forEach { record ->
            add(out, record.time, "resting_heart_rate", record.beatsPerMinute.toDouble(), origin(record), "resting_hr:${recordId(record)}")
        }
        client.readRecords(ReadRecordsRequest(WeightRecord::class, historyRange)).records.forEach { record ->
            add(out, record.time, "weight_kg", record.weight.inKilograms, origin(record), "weight:${recordId(record)}")
        }
        client.readRecords(ReadRecordsRequest(BodyFatRecord::class, historyRange)).records.forEach { record ->
            add(out, record.time, "body_fat_pct", record.percentage.value, origin(record), "body_fat:${recordId(record)}")
        }
        client.readRecords(ReadRecordsRequest(BodyWaterMassRecord::class, historyRange)).records.forEach { record ->
            add(out, record.time, "body_water_mass_kg", record.mass.inKilograms, origin(record), "body_water:${recordId(record)}")
        }
        client.readRecords(ReadRecordsRequest(BoneMassRecord::class, historyRange)).records.forEach { record ->
            add(out, record.time, "bone_mass_kg", record.mass.inKilograms, origin(record), "bone_mass:${recordId(record)}")
        }
        client.readRecords(ReadRecordsRequest(LeanBodyMassRecord::class, historyRange)).records.forEach { record ->
            add(out, record.time, "lean_mass_kg", record.mass.inKilograms, origin(record), "lean_mass:${recordId(record)}")
        }
        client.readRecords(ReadRecordsRequest(HeightRecord::class, historyRange)).records.forEach { record ->
            add(out, record.time, "height_m", record.height.inMeters, origin(record), "height:${recordId(record)}")
        }
        client.readRecords(ReadRecordsRequest(BasalMetabolicRateRecord::class, historyRange)).records.forEach { record ->
            add(out, record.time, "basal_metabolic_rate_kcal", record.basalMetabolicRate.inKilocaloriesPerDay, origin(record), "bmr:${recordId(record)}")
        }
        client.readRecords(ReadRecordsRequest(SleepSessionRecord::class, historyRange)).records.forEach { record ->
            val duration = ChronoUnit.SECONDS.between(record.startTime, record.endTime).toDouble() / 60.0
            out.put(JSONObject().put("ts", record.endTime.toString()).put("type", "sleep_min").put("value", duration).put("source", origin(record)).put("external_id", "sleep:${recordId(record)}").put("start", record.startTime.toString()).put("end", record.endTime.toString()))
        }
        client.readRecords(ReadRecordsRequest(ExerciseSessionRecord::class, historyRange)).records.forEach { record ->
            val duration = ChronoUnit.SECONDS.between(record.startTime, record.endTime).toDouble() / 60.0
            out.put(JSONObject().put("ts", record.endTime.toString()).put("type", "exercise_duration_min").put("value", duration).put("source", origin(record)).put("external_id", "exercise:${recordId(record)}").put("start", record.startTime.toString()).put("end", record.endTime.toString()).put("exerciseType", record.exerciseType))
        }

        return JSONObject().put("source", "health_connect").put("timezone", zone.id).put("from", now.minusDays(days).toInstant().toString()).put("to", now.toInstant().toString()).put("samples", out)
    }

    private fun add(out: JSONArray, ts: Instant, type: String, value: Double, source: String, externalId: String) {
        if (value.isFinite()) out.put(JSONObject().put("ts", ts.toString()).put("type", type).put("value", value).put("source", source).put("source_id", source).put("external_id", externalId))
    }

    private fun origin(record: Any): String = try {
        val metadata = record.javaClass.getMethod("getMetadata").invoke(record)
        val dataOrigin = metadata.javaClass.getMethod("getDataOrigin").invoke(metadata)
        dataOrigin.javaClass.getMethod("getPackageName").invoke(dataOrigin) as String
    } catch (_: Exception) { "health_connect" }

    private fun recordId(record: Any): String = try {
        val metadata = record.javaClass.getMethod("getMetadata").invoke(record)
        metadata.javaClass.getMethod("getId").invoke(metadata) as String
    } catch (_: Exception) { "${record.javaClass.simpleName}:${record.hashCode()}" }
}
