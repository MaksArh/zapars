param(
    [Parameter(Mandatory = $true)]
    [int]$WatchPid
)

$ErrorActionPreference = 'SilentlyContinue'

$signature = @'
[DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
public static extern uint SetThreadExecutionState(uint esFlags);
'@

$PowerApi = Add-Type -MemberDefinition $signature -Name 'PowerApi' -Namespace 'Win32' -PassThru

# ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x00000001)
# Экран OLED может спокойно гаснуть, но система и Wi-Fi не уснут.
[uint32]$ES_CONTINUOUS = 2147483648
[uint32]$ES_SYSTEM_REQUIRED = 1
[uint32]$KEEP_AWAKE = $ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED

try {
    while ($true) {
        $proc = Get-Process -Id $WatchPid -ErrorAction SilentlyContinue
        if (-not $proc) {
            break
        }
        [void]$PowerApi::SetThreadExecutionState($KEEP_AWAKE)
        Start-Sleep -Seconds 30
    }
}
finally {
    [void]$PowerApi::SetThreadExecutionState($ES_CONTINUOUS)
}
