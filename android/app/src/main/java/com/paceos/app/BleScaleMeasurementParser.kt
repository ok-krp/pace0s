package com.paceos.app

import java.time.LocalDateTime
import java.time.ZoneId

/**
 * Decodes the standard Bluetooth SIG Weight Scale (0x181D/0x2A9D) and
 * Body Composition (0x181B/0x2A9C) measurement characteristics.
 *
 * A packet is either decoded completely or rejected. Multi-packet Body
 * Composition measurements are deliberately rejected until reassembly exists.
 */
internal object BleScaleMeasurementParser {
    data class Measurement(val type: String, val value: Double, val timestampMs: Long)

    private const val IMPERIAL_TO_KG = 0.45359237
    private const val BODY_COMP_MULTI_PACKET = 1 shl 12

    fun parseWeightScale(data: ByteArray, fallbackTimestampMs: Long = System.currentTimeMillis()): List<Measurement> {
        if (data.size < 3) return emptyList()
        val flags = u8(data, 0)
        val imperial = (flags and 0x01) != 0
        var offset = 1
        val rawWeight = readU16(data, offset) ?: return emptyList()
        offset += 2
        val timestamp = if ((flags and (1 shl 1)) != 0) {
            val parsed = readDateTime(data, offset) ?: return emptyList()
            offset += 7
            parsed
        } else fallbackTimestampMs
        if ((flags and (1 shl 2)) != 0) {
            if (offset >= data.size) return emptyList()
            offset += 1 // User ID
        }

        val result = mutableListOf<Measurement>()
        val weightKg = massToKg(rawWeight, imperial, weightScale = true)
        if (weightKg in 2.0..400.0) result += Measurement("weight_kg", weightKg, timestamp)

        if ((flags and (1 shl 3)) != 0) {
            val rawBmi = readU16(data, offset) ?: return emptyList()
            offset += 2
            val rawHeight = readU16(data, offset) ?: return emptyList()
            offset += 2
            val bmi = rawBmi * 0.1
            if (rawBmi != 0xFFFF && bmi in 5.0..100.0) result += Measurement("bmi", bmi, timestamp)
            if (rawHeight != 0xFFFF) {
                val heightM = if (imperial) rawHeight * 0.00254 else rawHeight * 0.001
                if (heightM in 0.4..2.8) result += Measurement("height_m", heightM, timestamp)
            }
        }
        // Reject malformed lengths even when a field is not used by Pace.
        if (offset > data.size) return emptyList()
        return result
    }

    fun parseBodyComposition(data: ByteArray, fallbackTimestampMs: Long = System.currentTimeMillis()): List<Measurement> {
        if (data.size < 4) return emptyList()
        val flags = readU16(data, 0) ?: return emptyList()
        if ((flags and BODY_COMP_MULTI_PACKET) != 0) return emptyList()
        val imperial = (flags and 0x01) != 0
        var offset = 2

        val rawBodyFat = readU16(data, offset) ?: return emptyList()
        offset += 2
        if (rawBodyFat == 0xFFFF) return emptyList()

        val timestamp = if ((flags and (1 shl 1)) != 0) {
            val parsed = readDateTime(data, offset) ?: return emptyList()
            offset += 7
            parsed
        } else fallbackTimestampMs

        if ((flags and (1 shl 2)) != 0) {
            if (offset >= data.size) return emptyList()
            offset += 1 // User ID
        }

        val result = mutableListOf<Measurement>()
        val bodyFatPct = rawBodyFat * 0.1
        if (bodyFatPct in 0.0..100.0) result += Measurement("body_fat_pct", bodyFatPct, timestamp)

        fun takeU16(flag: Int): Int? {
            if ((flags and (1 shl flag)) == 0) return null
            val value = readU16(data, offset) ?: throw MalformedPacket()
            offset += 2
            return value
        }

        try {
            // Fields follow the order defined by the Bluetooth GATT specification.
            takeU16(3)?.let { raw ->
                if (raw != 0xFFFF && raw in 500..50000) result += Measurement("basal_metabolism_kj", raw.toDouble(), timestamp)
            }
            takeU16(4)?.let { raw ->
                val pct = raw * 0.1
                if (raw != 0xFFFF && pct in 0.0..100.0) result += Measurement("muscle_pct", pct, timestamp)
            }
            takeU16(5)?.let { raw ->
                if (raw != 0xFFFF) addMass(result, "muscle_mass_kg", raw, imperial, timestamp)
            }
            takeU16(6)?.let { raw ->
                if (raw != 0xFFFF) addMass(result, "fat_free_mass_kg", raw, imperial, timestamp)
            }
            takeU16(7)?.let { raw ->
                if (raw != 0xFFFF) addMass(result, "soft_lean_mass_kg", raw, imperial, timestamp)
            }
            takeU16(8)?.let { raw ->
                if (raw != 0xFFFF) addMass(result, "body_water_mass_kg", raw, imperial, timestamp)
            }
            takeU16(9)?.let { raw ->
                val ohms = raw * 0.1
                if (raw != 0xFFFF && ohms in 0.0..3000.0) result += Measurement("impedance_ohm", ohms, timestamp)
            }
            takeU16(10)?.let { raw ->
                if (raw != 0xFFFF) addMass(result, "weight_kg", raw, imperial, timestamp)
            }
            takeU16(11)?.let { raw ->
                if (raw != 0xFFFF) {
                    val heightM = if (imperial) raw * 0.00254 else raw * 0.001
                    if (heightM in 0.4..2.8) result += Measurement("height_m", heightM, timestamp)
                }
            }
        } catch (_: MalformedPacket) {
            return emptyList()
        }

        return result
    }

    private fun addMass(
        output: MutableList<Measurement>,
        type: String,
        raw: Int,
        imperial: Boolean,
        timestamp: Long,
    ) {
        val kg = massToKg(raw, imperial, weightScale = false)
        if (kg in 0.05..400.0) output += Measurement(type, kg, timestamp)
    }

    private fun massToKg(raw: Int, imperial: Boolean, weightScale: Boolean): Double {
        val unitValue = if (weightScale) raw * 0.01 else raw * 0.005
        return if (imperial) unitValue * IMPERIAL_TO_KG else unitValue
    }

    private fun readDateTime(data: ByteArray, offset: Int): Long? {
        if (offset < 0 || offset + 7 > data.size) return null
        return try {
            val year = readU16(data, offset) ?: return null
            val date = LocalDateTime.of(
                year,
                u8(data, offset + 2),
                u8(data, offset + 3),
                u8(data, offset + 4),
                u8(data, offset + 5),
                u8(data, offset + 6),
            )
            date.atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
        } catch (_: Exception) {
            null
        }
    }

    private fun readU16(data: ByteArray, offset: Int): Int? {
        if (offset < 0 || offset + 2 > data.size) return null
        return u8(data, offset) or (u8(data, offset + 1) shl 8)
    }

    private fun u8(data: ByteArray, offset: Int): Int = data[offset].toInt() and 0xFF

    private class MalformedPacket : RuntimeException()
}
