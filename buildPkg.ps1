# npm run build

$timestamp = Get-Date -Format "yyyyMMdd"
$packageJson = Get-Content -Path .\package.json -raw | ConvertFrom-Json
$version = $packageJson.version
$DIST_FOLDER = ".\package\kikoeru-win-x64-v$version-$timestamp"

# Remove the distribution folder if it exists
if (Test-Path -Path $DIST_FOLDER -PathType Container) {
    Remove-Item -Path $DIST_FOLDER -Recurse -Force
}

# Create the distribution folder
New-Item -Path $DIST_FOLDER -ItemType Directory

# Package the application using 'pkg'
npx pkg .\package.json -t node22-win-x64 --out-path $DIST_FOLDER

# Copy package assets
Copy-Item -Path .\package_assets\* -Destination $DIST_FOLDER -Recurse

# Copy ffprobe.exe
Copy-Item -Path ..\ffprobe.exe -Destination $DIST_FOLDER
Copy-Item -Path ..\ffmpeg.exe -Destination $DIST_FOLDER

# 创建压缩包
$zipFileName = "$($DIST_FOLDER.TrimEnd('\')).zip"
if (Test-Path -Path $zipFileName)
{
    Remove-Item -Path $zipFileName -Force
}
Compress-Archive -Path $DIST_FOLDER -DestinationPath $zipFileName

# Copy 测试文件
Copy-Item -Path .\package\test_config -Destination $DIST_FOLDER\config -Recurse

# Open the distribution folder in Explorer
Invoke-Item -Path $DIST_FOLDER


