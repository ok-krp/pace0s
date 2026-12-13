param(
    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$PaceOrigin
)

$ErrorActionPreference = "Stop"

try {
    $originUri = [Uri]$PaceOrigin
} catch {
    throw "PaceOrigin doit être l'origine HTTPS exacte du Preview Pace."
}

if (-not $originUri.IsAbsoluteUri -or $originUri.Scheme -ne "https" -or
    $originUri.AbsolutePath -ne "/" -or $originUri.Query -or $originUri.Fragment) {
    throw "PaceOrigin doit être une origine HTTPS sans chemin, paramètre ni fragment."
}

$normalizedOrigin = $originUri.GetLeftPart([UriPartial]::Authority)
$allowedOrigins = @($normalizedOrigin)
$ollama = Get-Command ollama -ErrorAction SilentlyContinue
if (-not $ollama) {
    throw "Ollama CLI introuvable. Installe ou démarre Ollama pour Windows avant de continuer."
}

$existing = [Environment]::GetEnvironmentVariable("OLLAMA_ORIGINS", "User")
if ($existing) {
    $allowedOrigins += $existing.Split(",") | ForEach-Object { $_.Trim() } | Where-Object { $_ }
}

$finalOrigins = $allowedOrigins | Where-Object { $_ } | Select-Object -Unique
[Environment]::SetEnvironmentVariable("OLLAMA_ORIGINS", ($finalOrigins -join ","), "User")

Write-Host ""
Write-Host "Origines Pace autorisées dans OLLAMA_ORIGINS :" -ForegroundColor Green
$finalOrigins | ForEach-Object { Write-Host "  $_" }

$models = (& ollama list 2>$null | Out-String)
if ($LASTEXITCODE -ne 0) {
    Write-Warning "Le serveur Ollama ne répond pas encore. Ferme puis relance Ollama depuis Windows."
} elseif ($models -notmatch "(?m)^qwen3\.5:9b\s") {
    $answer = Read-Host "Le modèle qwen3.5:9b n'apparaît pas dans ollama list. Le télécharger maintenant ? (o/N)"
    if ($answer -match "^(o|oui|y|yes)$") {
        & ollama pull qwen3.5:9b
        if ($LASTEXITCODE -ne 0) { throw "Échec du téléchargement qwen3.5:9b." }
    } else {
        Write-Warning "Le modèle sera nécessaire pour utiliser l'IA locale. Lance : ollama pull qwen3.5:9b"
    }
}

Write-Host ""
Write-Host "Configuration enregistrée pour l'utilisateur Windows." -ForegroundColor Green
Write-Host "Quitte complètement Ollama (icône de la zone de notification), puis relance-le." -ForegroundColor Yellow
Write-Host "L'API locale utilisée par Pace reste http://127.0.0.1:11434."
