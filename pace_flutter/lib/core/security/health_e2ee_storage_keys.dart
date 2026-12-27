/// Namespaces local Health E2EE secrets by the authenticated Supabase account.
///
/// The account UUID is not secret; including it in the key name prevents a
/// second account on the same installation from reading the first account's
/// device identity, encryption keys, or unfinished pairing material.
class HealthE2eeStorageKeys {
  const HealthE2eeStorageKeys._();

  static String accountScoped(String key, String userId) {
    final accountId = userId.trim();
    if (accountId.isEmpty || accountId.contains('\n') || accountId.contains('\r')) {
      throw ArgumentError.value(userId, 'userId', 'A non-empty account ID is required.');
    }
    return '$key.account.$accountId';
  }

  static String pairing(
    String prefix,
    String userId,
    String sessionId,
    String suffix,
  ) {
    if (sessionId.trim().isEmpty || suffix.trim().isEmpty) {
      throw ArgumentError('A session ID and storage-key suffix are required.');
    }
    return accountScoped('$prefix$sessionId.$suffix', userId);
  }
}
