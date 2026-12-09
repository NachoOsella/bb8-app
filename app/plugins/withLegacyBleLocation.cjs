const { withAndroidManifest } = require('expo/config-plugins');

module.exports = (config) => withAndroidManifest(config, (mod) => {
  const manifest = mod.modResults.manifest;
  const sdk23Permissions = manifest['uses-permission-sdk-23'];
  if (!sdk23Permissions) return mod;

  // Use the same tag as the BLE library manifest so Gradle merges the capped entries.
  manifest['uses-permission-sdk-23'] = sdk23Permissions.filter((permission) => {
    const name = permission.$['android:name'];
    if (name !== 'android.permission.ACCESS_FINE_LOCATION' &&
        name !== 'android.permission.ACCESS_COARSE_LOCATION') return true;

    (manifest['uses-permission'] ??= []).push(permission);
    return false;
  });
  return mod;
});
