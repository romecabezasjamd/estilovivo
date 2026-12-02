# Descarga una copia de seguridad cifrada de Estilo Vivo y la guarda con la fecha en tu carpeta de copias.
# Conserva las 30 más recientes y avisa si algo falla. Lo ejecuta cada día el Programador de tareas
# (ver programar-copias.ps1). También puedes ejecutarlo a mano cuando quieras.
#
# Configuración (la crea programar-copias.ps1, NO está en el repositorio):
#   %LOCALAPPDATA%\EstiloVivo\copias.json   carpeta de destino y dirección del servidor
#   %LOCALAPPDATA%\EstiloVivo\token.xml     el BACKUP_TOKEN, cifrado con tu usuario de Windows (solo tú puedes leerlo)
#   %LOCALAPPDATA%\EstiloVivo\github.xml    (opcional) token de GitHub, cifrado igual: si existe, la copia se sube
#                                           también como Release a tu repositorio privado (copias.json › repo)
param(
  [string]$Destino,
  [string]$Url,
  [int]$Conservar = 30,
  [string]$ArchivoToken,  # solo para pruebas: otro archivo de token
  [string]$ArchivoTokenGitHub,  # solo para pruebas: otro archivo de token de GitHub
  [string]$Repo,  # usuario/repositorio de GitHub; por defecto el de copias.json
  [string]$ApiGitHub = 'https://api.github.com',  # solo para pruebas
  [string]$SubidasGitHub = 'https://uploads.github.com'  # solo para pruebas
)

$ErrorActionPreference = 'Stop'
$ConfigDir = Join-Path $env:LOCALAPPDATA 'EstiloVivo'
$ConfigFile = Join-Path $ConfigDir 'copias.json'
$TokenFile = if ($ArchivoToken) { $ArchivoToken } else { Join-Path $ConfigDir 'token.xml' }
$LogFile = Join-Path $ConfigDir 'copias.log'
$UrlPorDefecto = 'https://estilovivo.xyoncloud.win/api/admin/backup'

function Escribir-Log([string]$texto) {
  $linea = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $texto
  Write-Host $linea
  try {
    if (-not (Test-Path $ConfigDir)) { New-Item -ItemType Directory -Path $ConfigDir -Force | Out-Null }
    Add-Content -Path $LogFile -Value $linea -Encoding UTF8
  } catch { }
}

function Avisar([string]$titulo, [string]$texto, [bool]$esError) {
  # Aviso en la esquina de la pantalla (funciona también cuando lo lanza el Programador de tareas)
  try {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $n = New-Object System.Windows.Forms.NotifyIcon
    $n.Icon = if ($esError) { [System.Drawing.SystemIcons]::Error } else { [System.Drawing.SystemIcons]::Information }
    $n.BalloonTipIcon = if ($esError) { 'Error' } else { 'Info' }
    $n.BalloonTipTitle = $titulo
    $n.BalloonTipText = $texto
    $n.Visible = $true
    $n.ShowBalloonTip(15000)
    Start-Sleep -Seconds 8
    $n.Dispose()
  } catch { }
}

function Fallo([string]$motivo) {
  Escribir-Log "ERROR: $motivo"
  if ($script:Carpeta -and (Test-Path $script:Carpeta)) {
    $aviso = Join-Path $script:Carpeta 'ULTIMA-COPIA-FALLO.txt'
    $texto = "La copia de seguridad de Estilo Vivo del $(Get-Date -Format 'dd/MM/yyyy HH:mm') ha fallado.`r`n`r`nMotivo: $motivo`r`n`r`nMás detalles en: $LogFile`r`nCuando una copia salga bien, este aviso se borra solo."
    try { [System.IO.File]::WriteAllText($aviso, $texto, (New-Object System.Text.UTF8Encoding($true))) } catch { }
  }
  Avisar 'Estilo Vivo: la copia ha FALLADO' $motivo $true
  exit 1
}

# ---------- Configuración ----------
$config = $null
if (Test-Path $ConfigFile) {
  try { $config = Get-Content $ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { }
}
if (-not $Destino -and $config) { $Destino = $config.destino }
if (-not $Url -and $config -and $config.url) { $Url = $config.url }
if (-not $Url) { $Url = $UrlPorDefecto }
$script:Carpeta = $Destino
if (-not $Destino) { Fallo 'No sé dónde guardar las copias. Ejecuta primero PROGRAMAR-COPIAS.bat.' }
if (-not (Test-Path $Destino)) {
  try { New-Item -ItemType Directory -Path $Destino -Force | Out-Null } catch { Fallo "No se puede crear la carpeta $Destino" }
}
if (-not (Test-Path $TokenFile)) { Fallo 'Falta el token de las copias. Ejecuta primero PROGRAMAR-COPIAS.bat.' }

try {
  $seguro = Import-Clixml -Path $TokenFile
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($seguro)
  $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
} catch {
  Fallo 'No se puede leer el token guardado. Vuelve a ejecutar PROGRAMAR-COPIAS.bat.'
}

# ---------- Descarga ----------
Add-Type -AssemblyName System.Net.Http
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$nombre = 'estilovivo-copia-{0}.evbk' -f (Get-Date -Format 'yyyyMMdd-HHmmss')
$final = Join-Path $Destino $nombre
$parcial = "$final.descargando"
Escribir-Log "Descargando copia de $Url ..."

$cliente = New-Object System.Net.Http.HttpClient
$cliente.Timeout = [TimeSpan]::FromMinutes(60)
$cliente.DefaultRequestHeaders.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $token)
$token = $null
try {
  $respuesta = $cliente.GetAsync($Url, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
  $codigo = [int]$respuesta.StatusCode
  if ($codigo -ne 200) {
    $motivo = switch ($codigo) {
      401 { 'El servidor no acepta el token (401). Comprueba que BACKUP_TOKEN en Coolify es el mismo que escribiste.' }
      404 { 'Las copias no están activadas en el servidor (404): faltan BACKUP_TOKEN o BACKUP_PASSWORD en Coolify, o no se ha desplegado.' }
      429 { 'Demasiadas copias seguidas (429). Prueba dentro de una hora.' }
      default { "El servidor respondió con el código $codigo." }
    }
    Fallo $motivo
  }
  $entrada = $respuesta.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
  $salida = [System.IO.File]::Create($parcial)
  try { $entrada.CopyTo($salida) } finally { $salida.Dispose(); $entrada.Dispose() }
} catch {
  if (Test-Path $parcial) { Remove-Item $parcial -Force -ErrorAction SilentlyContinue }
  Fallo "No se pudo descargar: $($_.Exception.GetBaseException().Message)"
} finally {
  $cliente.Dispose()
}

# ---------- Comprobación ----------
$tamano = (Get-Item $parcial).Length
$cabecera = New-Object byte[] 6
$fs = [System.IO.File]::OpenRead($parcial)
try { [void]$fs.Read($cabecera, 0, 6) } finally { $fs.Dispose() }
if ($tamano -lt 1024 -or [System.Text.Encoding]::ASCII.GetString($cabecera) -ne "EVBK1`n") {
  Remove-Item $parcial -Force -ErrorAction SilentlyContinue
  Fallo "El archivo descargado no es una copia válida ($tamano bytes)."
}
Move-Item -Path $parcial -Destination $final -Force
$mb = [math]::Round($tamano / 1MB, 1)
Escribir-Log "Copia guardada: $final ($mb MB)"

# ---------- Conservar solo las más recientes ----------
$copias = Get-ChildItem -Path $Destino -Filter 'estilovivo-copia-*.evbk' | Sort-Object Name -Descending
if ($copias.Count -gt $Conservar) {
  foreach ($vieja in ($copias | Select-Object -Skip $Conservar)) {
    Remove-Item $vieja.FullName -Force
    Escribir-Log "Borrada copia antigua: $($vieja.Name)"
  }
}
Get-ChildItem -Path $Destino -Filter '*.descargando' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
$aviso = Join-Path $Destino 'ULTIMA-COPIA-FALLO.txt'
if (Test-Path $aviso) { Remove-Item $aviso -Force -ErrorAction SilentlyContinue }

# ---------- Subir también a GitHub (opcional) ----------
# La copia ya está a salvo en la carpeta; si GitHub falla, se avisa pero no se pierde nada.
$TokenGitHubFile = if ($ArchivoTokenGitHub) { $ArchivoTokenGitHub } else { Join-Path $ConfigDir 'github.xml' }
$repo = if ($Repo) { $Repo } elseif ($config -and $config.repo) { [string]$config.repo } else { $null }
if (-not $repo -or -not (Test-Path $TokenGitHubFile)) {
  Escribir-Log 'Subida a GitHub no configurada: solo copia local.'
  exit 0
}
$script:Carpeta = $null  # los fallos de GitHub no dejan ULTIMA-COPIA-FALLO.txt: la copia local está bien
try {
  $seguroGh = Import-Clixml -Path $TokenGitHubFile
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($seguroGh)
  $tokenGh = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
} catch {
  Fallo 'Copia guardada en tu carpeta, pero no se puede leer el token de GitHub. Vuelve a ejecutar PROGRAMAR-COPIAS.bat.'
}

$gh = New-Object System.Net.Http.HttpClient
$gh.Timeout = [TimeSpan]::FromMinutes(60)
$gh.DefaultRequestHeaders.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $tokenGh)
$tokenGh = $null
$gh.DefaultRequestHeaders.UserAgent.ParseAdd('estilovivo-copias')
$gh.DefaultRequestHeaders.Accept.ParseAdd('application/vnd.github+json')
$gh.DefaultRequestHeaders.Add('X-GitHub-Api-Version', '2022-11-28')

function Pedir-GitHub([string]$metodo, [string]$url, $contenido) {
  $peticion = New-Object System.Net.Http.HttpRequestMessage((New-Object System.Net.Http.HttpMethod($metodo)), $url)
  if ($contenido) { $peticion.Content = $contenido }
  $r = $gh.SendAsync($peticion).GetAwaiter().GetResult()
  $texto = $r.Content.ReadAsStringAsync().GetAwaiter().GetResult()
  $codigo = [int]$r.StatusCode
  if ($codigo -ge 300) {
    $motivo = switch ($codigo) {
      401 { 'GitHub no acepta el token (401): puede haber caducado. Crea otro y vuelve a ejecutar PROGRAMAR-COPIAS.bat.' }
      403 { 'El token de GitHub no tiene permiso (403): necesita «Contents: Read and write» sobre el repositorio de copias.' }
      404 { "GitHub no encuentra el repositorio $repo (404), o el token no tiene acceso a él." }
      default { "GitHub respondió con el código $codigo." }
    }
    throw $motivo
  }
  if (-not $texto) { return $null }
  # En PowerShell 5 una lista JSON llega como un único objeto: al devolverla así se reparte en elementos
  $datos = ConvertFrom-Json $texto
  return $datos
}

try {
  $etiqueta = [System.IO.Path]::GetFileNameWithoutExtension($nombre)
  $cuerpo = @{
    tag_name = $etiqueta
    name = 'Copia {0} (desde el PC)' -f (Get-Date -Format 'dd/MM/yyyy HH:mm')
    body = "Copia de seguridad cifrada de Estilo Vivo. Para abrirla: node server/scripts/restaurar-copia.mjs $nombre <carpeta> (pide BACKUP_PASSWORD)."
  } | ConvertTo-Json
  $json = New-Object System.Net.Http.StringContent($cuerpo, [System.Text.Encoding]::UTF8, 'application/json')
  Escribir-Log "Subiendo la copia a GitHub ($repo)..."
  $release = Pedir-GitHub 'POST' "$ApiGitHub/repos/$repo/releases" $json

  $flujo = [System.IO.File]::OpenRead($final)
  try {
    $binario = New-Object System.Net.Http.StreamContent($flujo)
    $binario.Headers.ContentType = New-Object System.Net.Http.Headers.MediaTypeHeaderValue('application/octet-stream')
    try {
      [void](Pedir-GitHub 'POST' "$SubidasGitHub/repos/$repo/releases/$($release.id)/assets?name=$([Uri]::EscapeDataString($nombre))" $binario)
    } catch {
      # Sin el archivo, la Release no sirve: se borra para no dejarla vacía
      try { [void](Pedir-GitHub 'DELETE' "$ApiGitHub/repos/$repo/releases/$($release.id)" $null) } catch { }
      try { [void](Pedir-GitHub 'DELETE' "$ApiGitHub/repos/$repo/git/refs/tags/$etiqueta" $null) } catch { }
      throw
    }
  } finally { $flujo.Dispose() }
  Escribir-Log "Copia subida a GitHub: $etiqueta"

  # Conservar en GitHub solo las más recientes (Release + etiqueta, sin dejar rastro)
  $todas = @()
  $pagina = 1
  do {
    $lote = @(Pedir-GitHub 'GET' "$ApiGitHub/repos/$repo/releases?per_page=100&page=$pagina" $null)
    $todas += $lote
    $pagina++
  } while ($lote.Count -eq 100)
  $viejas = $todas | Where-Object { $_.tag_name -like 'estilovivo-copia-*' } | Sort-Object tag_name -Descending | Select-Object -Skip $Conservar
  foreach ($v in $viejas) {
    [void](Pedir-GitHub 'DELETE' "$ApiGitHub/repos/$repo/releases/$($v.id)" $null)
    try { [void](Pedir-GitHub 'DELETE' "$ApiGitHub/repos/$repo/git/refs/tags/$($v.tag_name)" $null) } catch { }
    Escribir-Log "Borrada de GitHub la copia antigua: $($v.tag_name)"
  }
} catch {
  Fallo "Copia guardada en tu carpeta, pero no se pudo subir a GitHub: $($_.Exception.GetBaseException().Message)"
} finally {
  $gh.Dispose()
}
exit 0
