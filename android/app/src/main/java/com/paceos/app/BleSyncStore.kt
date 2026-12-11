package com.paceos.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONArray
import org.json.JSONObject

object BleSyncStore {
    private const val PREFS="pace_ble"; private const val QUEUE="queue"; private const val ADDRESS="address"; private const val NAME="name"
    private const val DEVICE_USER_ID="device_user_id"; private const val ACTIVE_USER_ID="active_user_id"

    @Synchronized fun enqueue(ctx:Context,sample:JSONObject) {
        val userId=sample.optString("owner_user_id")
        require(userId.isNotBlank()) { "An authenticated owner is required for BLE samples" }
        val queueId=sample.optString("queue_id").ifBlank { UUID.randomUUID().toString() }
        val encrypted=BleQueueCrypto.encrypt(sample.put("queue_id",queueId).toString())
        val prefs=ctx.getSharedPreferences(PREFS,Context.MODE_PRIVATE); val current=readRaw(prefs)
        current.put(JSONObject().put("queue_id",queueId).put("ciphertext",encrypted.ciphertext).put("iv",encrypted.iv).put("created_at",System.currentTimeMillis()))
        check(prefs.edit().putString(QUEUE,current.toString()).commit()) { "Unable to persist encrypted BLE queue item" }
    }
    @Synchronized fun readForAccount(ctx:Context,userId:String):JSONArray {
        val result=JSONArray(); if(userId.isBlank())return result
        val current=readRaw(ctx.getSharedPreferences(PREFS,Context.MODE_PRIVATE))
        for(index in 0 until current.length()){
            val item=current.optJSONObject(index)?:continue
            try {
                val payload=JSONObject(BleQueueCrypto.decrypt(item.getString("ciphertext"),item.getString("iv")))
                if(payload.optString("owner_user_id")!=userId)continue
                payload.put("queue_id",item.getString("queue_id")); result.put(payload)
            } catch(_:Exception) { /* Retain unreadable ciphertext; never expose or relabel it. */ }
        }
        return result
    }
    @Synchronized fun pendingCountForAccount(ctx:Context,userId:String):Int=readForAccount(ctx,userId).length()
    @Synchronized fun acknowledge(ctx:Context,queueId:String,expectedUserId:String):Boolean {
        if(queueId.isBlank()||expectedUserId.isBlank())return false
        val prefs=ctx.getSharedPreferences(PREFS,Context.MODE_PRIVATE); val current=readRaw(prefs); val remaining=JSONArray(); var removed=false
        for(index in 0 until current.length()){
            val item=current.optJSONObject(index)?:continue
            if(item.optString("queue_id")==queueId){
                val owner=try { JSONObject(BleQueueCrypto.decrypt(item.getString("ciphertext"),item.getString("iv"))).optString("owner_user_id") } catch (_:Exception) { return false }
                if(owner!=expectedUserId)return false
                removed=true
            } else remaining.put(item)
        }
        if(!removed)return false
        check(prefs.edit().putString(QUEUE,remaining.toString()).commit()) { "Unable to acknowledge BLE queue item" }
        return true
    }
    @Synchronized fun setActiveAccountId(ctx:Context,userId:String){ctx.getSharedPreferences(PREFS,Context.MODE_PRIVATE).edit().putString(ACTIVE_USER_ID,userId).commit()}
    fun activeAccountId(ctx:Context):String=ctx.getSharedPreferences(PREFS,Context.MODE_PRIVATE).getString(ACTIVE_USER_ID,"")?:""
    fun saveDevice(ctx:Context,address:String,name:String,userId:String){ctx.getSharedPreferences(PREFS,Context.MODE_PRIVATE).edit().putString(ADDRESS,address).putString(NAME,name).putString(DEVICE_USER_ID,userId).commit()}
    fun device(ctx:Context):Pair<String,String>?{val p=ctx.getSharedPreferences(PREFS,Context.MODE_PRIVATE);val a=p.getString(ADDRESS,null)?:return null;return a to (p.getString(NAME,"Montre")?:"Montre")}
    fun deviceUserId(ctx:Context):String=ctx.getSharedPreferences(PREFS,Context.MODE_PRIVATE).getString(DEVICE_USER_ID,"")?:""
    fun clearDevice(ctx:Context){ctx.getSharedPreferences(PREFS,Context.MODE_PRIVATE).edit().remove(ADDRESS).remove(NAME).remove(DEVICE_USER_ID).commit()}

    /** Encrypts legacy plaintext queue rows before they can be inspected or delivered. */
    private fun readRaw(prefs:android.content.SharedPreferences):JSONArray {
        val raw=JSONArray(prefs.getString(QUEUE,"[]")?:"[]"); val encryptedRows=JSONArray(); var migrated=false
        for(index in 0 until raw.length()){
            val item=raw.optJSONObject(index)?:continue
            if(item.has("ciphertext")&&item.has("iv")&&item.has("queue_id")){encryptedRows.put(item);continue}
            val id=item.optString("queue_id").ifBlank{UUID.randomUUID().toString()}
            val encrypted=BleQueueCrypto.encrypt(item.put("queue_id",id).toString())
            encryptedRows.put(JSONObject().put("queue_id",id).put("ciphertext",encrypted.ciphertext).put("iv",encrypted.iv).put("created_at",System.currentTimeMillis()))
            migrated=true
        }
        if(migrated||encryptedRows.length()!=raw.length())check(prefs.edit().putString(QUEUE,encryptedRows.toString()).commit()){ "Unable to encrypt legacy BLE queue" }
        return encryptedRows
    }
}
private object BleQueueCrypto {
    private const val KEY_ALIAS="pace-ble-queue-v1"; private const val TRANSFORMATION="AES/GCM/NoPadding"
    data class Encrypted(val ciphertext:String,val iv:String)
    private fun keyOrCreate():SecretKey{
        val ks=KeyStore.getInstance("AndroidKeyStore").apply{load(null)}
        val existing=ks.getKey(KEY_ALIAS,null); if(existing is SecretKey)return existing
        val generator=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore")
        generator.init(KeyGenParameterSpec.Builder(KEY_ALIAS,KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setRandomizedEncryptionRequired(true).build())
        return generator.generateKey()
    }
    private fun existingKeyOrNull():SecretKey?=KeyStore.getInstance("AndroidKeyStore").apply{load(null)}.getKey(KEY_ALIAS,null) as? SecretKey
    fun encrypt(plaintext:String):Encrypted{val c=Cipher.getInstance(TRANSFORMATION);c.init(Cipher.ENCRYPT_MODE,keyOrCreate());return Encrypted(Base64.encodeToString(c.doFinal(plaintext.toByteArray(Charsets.UTF_8)),Base64.NO_WRAP),Base64.encodeToString(c.iv,Base64.NO_WRAP))}
    fun decrypt(ciphertext:String,iv:String):String{val key=existingKeyOrNull()?:throw IllegalStateException("BLE queue key unavailable");val c=Cipher.getInstance(TRANSFORMATION);c.init(Cipher.DECRYPT_MODE,key,GCMParameterSpec(128,Base64.decode(iv,Base64.NO_WRAP)));return String(c.doFinal(Base64.decode(ciphertext,Base64.NO_WRAP)),Charsets.UTF_8)}
}
