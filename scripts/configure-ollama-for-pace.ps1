param(
    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$PaceOrigin,

    # Opt in only when a phone/tablet on the same trusted private Wi-Fi must
    # reach Ollama running on this PC. Ollama itself has no API authentication.
    [switch]$AllowLan
)

$ErrorActionPreference = "Stop"
$firewallRuleName = "PaceOS Ollama (Private LAN)"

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
    $allowedOrigins += $existing.Split(",") | ForEach-Object { $_.Trim() } | Where-Object { $_ -and $_ -ne "*" }
}

$finalOrigins = $allowedOrigins | Where-Object { $_ } | Select-Object -Unique
[Environment]::SetEnvironmentVariable("OLLAMA_ORIGINS", ($finalOrigins -join ","), "User")

$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator
)

if ($AllowLan) {
    if (-not $isAdmin) {
        throw "Le mode -AllowLan doit être configuré dans PowerShell en tant qu'administrateur pour limiter le pare-feu au profil Privé et au sous-réseau local."
    }

    # Ollama has no API key or user authentication. Bind only when explicitly
    # requested and rely on Windows Firewall Private + LocalSubnet as a second
    # boundary. Never configure router port forwarding.
    [Environment]::SetEnvironmentVariable("OLLAMA_HOST", "0.0.0.0:11434", "User")
    Get-NetFirewallRule -DisplayName $firewallRuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
    New-NetFirewallRule -DisplayName $firewallRuleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort 11434 -Profile Private -RemoteAddress LocalSubnet | Out-Null
} else {
    # Default mode remains loopback-only. Remove the opt-in LAN firewall rule
    # when possible so reverting the command closes the network exposure.
    if ([Environment]::GetEnvironmentVariable("OLLAMA_HOST", "User") -eq "0.0.0.0:11434") { [Environment]::SetEnvironmentVariable("OLLAMA_HOST", $null, "User") }
    $existingRule = Get-NetFirewallRule -DisplayName $firewallRuleName -ErrorAction SilentlyContinue
    if ($existingRule) {
        if (-not $isAdmin) {
            throw "Une règle pare-feu LAN PaceOS existe. Relance ce script sans -AllowLan dans PowerShell en tant qu'administrateur pour la supprimer."
        }
        $existingRule | Remove-NetFirewallRule
    }
}

Write-Host ""
Write-Host "Origines Pace autorisées dans OLLAMA_ORIGINS :" -ForegroundColor Green
$finalOrigins | ForEach-Object { Write-Host "  $_" }

if ($AllowLan) {
    $privateAddresses = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object {
            $_.IPAddress -match '^10\.' -or
            $_.IPAddress -match '^192\.168\.' -or
            $_.IPAddress -match '^172\.(1[6-9]|2[0-9]|3[01])\.'
        } |
        Select-Object -ExpandProperty IPAddress -Unique

    Write-Host ""
    Write-Host "Mode LAN activé : accès limité au pare-feu Windows, profil Privé, sous-réseau local." -ForegroundColor Yellow
    Write-Host "Depuis le téléphone sur le même Wi-Fi, configure l'adresse Ollama :"
    $privateAddresses | ForEach-Object { Write-Host "  http://$($_):11434" -ForegroundColor Green }
    Write-Warning "Ollama n'a pas d'authentification API intégrée. N'active ce mode que sur un Wi-Fi privé de confiance. Ne crée jamais de redirection de port sur le routeur."
} else {
    Write-Host ""
    Write-Host "Mode local uniquement : http://127.0.0.1:11434" -ForegroundColor Green
    Write-Host "Le téléphone ne peut pas joindre le PC avec l'adresse loopback. Pour un réseau Wi-Fi privé de confiance, relance avec -AllowLan."
}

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
Write-Host "Le mode -AllowLan ouvre uniquement TCP 11434 sur le profil Privé et LocalSubnet ; aucune règle Public n'est créée."
