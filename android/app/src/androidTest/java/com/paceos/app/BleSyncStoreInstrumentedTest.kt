package com.paceos.app

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class BleSyncStoreInstrumentedTest {
    private val context: Context = ApplicationProvider.getApplicationContext()
    @Test fun bleQueueIsEncryptedAccountScopedAndAcknowledgedPerSample() {
        context.getSharedPreferences("pace_ble", Context.MODE_PRIVATE).edit().clear().commit()
        val a=JSONObject().put("queue_id","queue-a").put("owner_user_id","user-a").put("ts",1797000000000L).put("type","heart_rate").put("value",72).put("source","ble:watch")
        val b=JSONObject().put("queue_id","queue-b").put("owner_user_id","user-b").put("ts",1797000001000L).put("type","weight_kg").put("value",64.5).put("source","ble:scale")
        BleSyncStore.enqueue(context,a); BleSyncStore.enqueue(context,b)
        val raw=context.getSharedPreferences("pace_ble",Context.MODE_PRIVATE).getString("queue","[]")?:"[]"
        assertTrue(raw.contains("ciphertext")); assertFalse(raw.contains("heart_rate")); assertFalse(raw.contains("64.5"))
        assertEquals(1,BleSyncStore.readForAccount(context,"user-a").length())
        assertEquals(1,BleSyncStore.readForAccount(context,"user-b").length())
        assertEquals(0,BleSyncStore.readForAccount(context,"user-c").length())
        assertFalse(BleSyncStore.acknowledge(context,"queue-a","user-b"))
        assertEquals(1,BleSyncStore.readForAccount(context,"user-a").length())
        assertTrue(BleSyncStore.acknowledge(context,"queue-a","user-a"))
        assertEquals(0,BleSyncStore.readForAccount(context,"user-a").length())
        assertEquals(1,BleSyncStore.readForAccount(context,"user-b").length())
    }
    @Test fun weightScaleDecoderHandlesMetricImperialBmiAndHeight() {
        val metric = byteArrayOf(0x08, 0x70, 0x36, 0xDC.toByte(), 0x00, 0xD6.toByte(), 0x00, 0xD6.toByte(), 0x06)
        val metricResult = BleScaleMeasurementParser.parseWeightScale(metric, 1_700_000_000_000L)
        assertEquals(3, metricResult.size)
        assertEquals("weight_kg", metricResult[0].type)
        assertEquals(70.0, metricResult[0].value, 0.001)
        assertEquals("bmi", metricResult[1].type)
        assertEquals(21.8, metricResult[1].value, 0.001)
        assertEquals("height_m", metricResult[2].type)
        assertEquals(1.75, metricResult[2].value, 0.001)

        val imperial = byteArrayOf(0x09, 0x28, 0x3C, 0xB4.toByte(), 0x02, 0xB2.toByte(), 0x02)
        val imperialResult = BleScaleMeasurementParser.parseWeightScale(imperial, 1_700_000_000_000L)
        assertEquals(3, imperialResult.size)
        assertEquals(69.853, imperialResult[0].value, 0.01)
        assertEquals(1.7526, imperialResult[2].value, 0.001)
    }

    @Test fun bodyCompositionDecoderReadsAllOptionalFieldsAndRejectsMultiPacket() {
        // Flags: BMR, muscle %, muscle mass, fat-free mass, soft lean mass,
        // body-water mass, impedance, weight, and height (all metric units).
        val flags = (1 shl 3) or (1 shl 4) or (1 shl 5) or (1 shl 6) or
            (1 shl 7) or (1 shl 8) or (1 shl 9) or (1 shl 10) or (1 shl 11)
        val bytes = byteArrayOf(
            flags.toByte(), (flags shr 8).toByte(),
            0xFA.toByte(), 0x00,       // 25.0 % body fat
            0x64, 0x19,                // 6500 kJ BMR
            0x90.toByte(), 0x01,       // 40.0 % muscle
            0xE0.toByte(), 0x2E,       // 60 kg muscle
            0xC8.toByte(), 0x32,       // 65 kg fat-free
            0xE0.toByte(), 0x2E,       // 60 kg soft lean
            0x70.toByte(), 0x17,       // 30 kg body water
            0x88.toByte(), 0x13,       // 500.0 ohm
            0xD8.toByte(), 0x32,       // 65 kg weight
            0xD6.toByte(), 0x06,       // 1.750 m height
        )
        val result = BleScaleMeasurementParser.parseBodyComposition(bytes, 1_700_000_000_000L)
        assertEquals(10, result.size)
        assertEquals("body_fat_pct", result[0].type)
        assertEquals(25.0, result[0].value, 0.001)
        assertEquals("basal_metabolism_kj", result[1].type)
        assertEquals(6500.0, result[1].value, 0.001)
        assertEquals("muscle_pct", result[2].type)
        assertEquals(40.0, result[2].value, 0.001)
        assertEquals(60.0, result[3].value, 0.001)
        assertEquals(65.0, result[4].value, 0.001)
        assertEquals(60.0, result[5].value, 0.001)
        assertEquals(30.0, result[6].value, 0.001)
        assertEquals(500.0, result[7].value, 0.001)
        assertEquals(65.0, result[8].value, 0.001)
        assertEquals(1.75, result[9].value, 0.001)

        val multiPacketFlags = flags or (1 shl 12)
        val multiPacket = bytes.copyOf().also {
            it[0] = multiPacketFlags.toByte()
            it[1] = (multiPacketFlags shr 8).toByte()
        }
        assertTrue(BleScaleMeasurementParser.parseBodyComposition(multiPacket).isEmpty())
        assertTrue(BleScaleMeasurementParser.parseWeightScale(byteArrayOf(0x08, 0x01)).isEmpty())
    }

    @Test fun optionalBluetoothDateTimeIsUsedForMeasurementTimestamp() {
        // 70 kg, followed by 2026-12-11 08:09:10 local time.
        val packet = byteArrayOf(0x02, 0x70, 0x36, 0xEA.toByte(), 0x07, 0x0C, 0x0B, 0x08, 0x09, 0x0A)
        val result = BleScaleMeasurementParser.parseWeightScale(packet, 1L)
        assertEquals(1, result.size)
        val expected = java.time.LocalDateTime.of(2026, 12, 11, 8, 9, 10)
            .atZone(java.time.ZoneId.systemDefault()).toInstant().toEpochMilli()
        assertEquals(expected, result.single().timestampMs)
    }

    @Test fun healthConnectQueueIsEncryptedAccountScopedAndAcknowledgedPerAccount() {
        context.getSharedPreferences("pace_health", Context.MODE_PRIVATE).edit().clear().commit()
        val payload = JSONObject().put("source", "health_connect").put("samples", org.json.JSONArray())
        val queueId = PendingHealthQueue.enqueue(context, payload, "user-a")
        val raw = context.getSharedPreferences("pace_health", Context.MODE_PRIVATE)
            .getString("pending_queue", "[]") ?: "[]"
        assertTrue(raw.contains("ciphertext"))
        assertFalse(raw.contains("health_connect"))
        assertEquals(1, PendingHealthQueue.readForDelivery(context, "user-a").items.length())
        assertEquals(0, PendingHealthQueue.readForDelivery(context, "user-b").items.length())
        assertFalse(PendingHealthQueue.acknowledge(context, queueId, "user-b"))
        assertEquals(1, PendingHealthQueue.readForDelivery(context, "user-a").items.length())
        assertTrue(PendingHealthQueue.acknowledge(context, queueId, "user-a"))
        assertEquals(0, PendingHealthQueue.readForDelivery(context, "user-a").items.length())
    }

}
