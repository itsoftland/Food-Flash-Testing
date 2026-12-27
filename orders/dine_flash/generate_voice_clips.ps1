# Dine Flash ONLY - generate the recorded announcement clips that are missing.
#
# The committed clips use Microsoft's Neerja voice (en-IN-NeerjaNeural, rate -6%), not
# Zira. This wrapper runs the Python generator, which uses the same voice, rate and audio
# processing (orders/dine_flash/neerja_tts.py): 22050 Hz, 16-bit, mono WAV. Existing
# clips are never replaced unless named with -Force.
#
# Needs internet access (the texts are sent to Microsoft's TTS service) and the Python
# packages edge-tts and miniaudio. Run from anywhere:
#   powershell -ExecutionPolicy Bypass -File orders\dine_flash\generate_voice_clips.ps1
#   powershell -ExecutionPolicy Bypass -File orders\dine_flash\generate_voice_clips.ps1 -Force your_table_is_ready_at
#   powershell -ExecutionPolicy Bypass -File orders\dine_flash\generate_voice_clips.ps1 -Voice jenny
# (-Voice jenny writes Jenny's own folder, orders\static\orders\audio\dine_flash\voice_jenny.)
# Then run collectstatic.

param(
    [string[]]$Force = @(),
    [ValidateSet("indian", "jenny")][string]$Voice = "indian",
    [string]$Python = "python"
)

$projectRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
$argsList = @("-m", "orders.dine_flash.generate_voice_clips", "--voice", $Voice)
foreach ($name in $Force) { $argsList += @("--force", $name) }

Push-Location $projectRoot
try {
    & $Python @argsList
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
