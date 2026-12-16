<#
  Builds the Site Monitor APK without Gradle (plain javac + Android build-tools).
  The app has zero third-party dependencies, so the APK stays tiny.

  Usage:
    .\build.ps1 -ServerUrl https://your-site.netlify.app
    .\build.ps1                      # server URL is typed on the login screen

  Output: android\build\site-monitor.apk  (signed, zip-aligned)
#>
param(
  [string]$ServerUrl = "https://monitoring.multifactors-sales.com",
  [string]$VersionName = "1.0.1",
  [int]$VersionCode = 2
)

$ErrorActionPreference = "Stop"
$here = $PSScriptRoot
$sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { "$env:LOCALAPPDATA\Android\Sdk" }
$bt = Get-ChildItem "$sdk\build-tools" -Directory | Sort-Object Name -Descending | Select-Object -First 1
$androidJar = "$sdk\platforms\android-34\android.jar"
if (-not (Test-Path $androidJar)) { throw "Missing $androidJar (install Android SDK Platform 34)" }
$aapt2 = "$($bt.FullName)\aapt2.exe"
$d8 = "$($bt.FullName)\d8.bat"
$zipalign = "$($bt.FullName)\zipalign.exe"
$apksigner = "$($bt.FullName)\apksigner.bat"

if ($ServerUrl -and $ServerUrl -notmatch '^[a-z]+://') { $ServerUrl = "https://$ServerUrl" }
$ServerUrl = $ServerUrl.TrimEnd('/')
if ($ServerUrl -and $ServerUrl -notmatch '^https://[^/\s]+$') {
  throw "ServerUrl must be a plain https:// origin (no path), e.g. https://example.netlify.app"
}

$build = "$here\build"
if (Test-Path $build) { Remove-Item $build -Recurse -Force }
New-Item -ItemType Directory -Force "$build\gen\com\monitoring\sites", "$build\classes", "$build\dex" | Out-Null

# Build-time constants.
@"
package com.monitoring.sites;

final class Config {
    static final String DEFAULT_SERVER = "$ServerUrl";
    static final String VERSION_NAME = "$VersionName";
    private Config() {}
}
"@ | Set-Content "$build\gen\com\monitoring\sites\Config.java" -Encoding ASCII

# 1. Resources + manifest -> base APK
& $aapt2 compile --dir "$here\res" -o "$build\res.zip"
if ($LASTEXITCODE) { throw "aapt2 compile failed" }
& $aapt2 link -o "$build\base.apk" -I $androidJar --manifest "$here\AndroidManifest.xml" `
  --min-sdk-version 26 --target-sdk-version 34 --version-code $VersionCode --version-name $VersionName `
  "$build\res.zip"
if ($LASTEXITCODE) { throw "aapt2 link failed" }

# 2. Java -> class files
$sources = @(Get-ChildItem "$here\src", "$build\gen" -Recurse -Filter *.java | ForEach-Object FullName)
& javac --release 11 -encoding UTF-8 -Xlint:all -Xlint:-options -classpath $androidJar -d "$build\classes" $sources
if ($LASTEXITCODE) { throw "javac failed" }

# 3. class files -> dex
$classes = @(Get-ChildItem "$build\classes" -Recurse -Filter *.class | ForEach-Object FullName)
& $d8 --release --min-api 26 --lib $androidJar --output "$build\dex" $classes
if ($LASTEXITCODE) { throw "d8 failed" }

# 4. add classes.dex to the APK
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open("$build\base.apk", "Update")
[void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
  $zip, "$build\dex\classes.dex", "classes.dex", [System.IO.Compression.CompressionLevel]::Optimal)
$zip.Dispose()

# 5. align + sign (local release keystore, created once, never committed)
& $zipalign -f -p 4 "$build\base.apk" "$build\aligned.apk"
if ($LASTEXITCODE) { throw "zipalign failed" }

$ksFile = "$here\release.keystore"
$ksProps = "$here\keystore.properties"
if (-not (Test-Path $ksFile)) {
  $bytes = New-Object byte[] 24
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $pw = [Convert]::ToBase64String($bytes) -replace '[^A-Za-z0-9]', 'x'
  & keytool -genkeypair -keystore $ksFile -storetype PKCS12 -alias monitor -keyalg RSA -keysize 3072 `
    -validity 10000 -storepass $pw -keypass $pw -dname "CN=Site Monitor"
  if ($LASTEXITCODE) { throw "keytool failed" }
  "password=$pw" | Set-Content $ksProps -Encoding ASCII
  Write-Host "Created $ksFile - back it up: you need it to publish updates."
}
$pw = ((Get-Content $ksProps | Where-Object { $_ -like "password=*" }) -replace '^password=', '').Trim()
& $apksigner sign --ks $ksFile --ks-key-alias monitor --ks-pass "pass:$pw" --key-pass "pass:$pw" `
  --out "$build\site-monitor.apk" "$build\aligned.apk"
if ($LASTEXITCODE) { throw "apksigner failed" }
& $apksigner verify "$build\site-monitor.apk"
if ($LASTEXITCODE) { throw "signature verification failed" }

Remove-Item "$build\aligned.apk", "$build\base.apk" -Force
$kb = [math]::Round((Get-Item "$build\site-monitor.apk").Length / 1KB, 1)
Write-Host "Built $build\site-monitor.apk ($kb KB)"
