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
}
