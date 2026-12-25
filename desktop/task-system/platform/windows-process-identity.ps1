param([string]$RequestPath, [switch]$Service)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Publish-Once([string]$Path, $Value) {
  $bytes = [Text.UTF8Encoding]::new($false).GetBytes(($Value | ConvertTo-Json -Depth 24 -Compress))
  $temporary = $Path + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
  $stream = [IO.FileStream]::new($temporary,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
  try { $stream.Write($bytes,0,$bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
  [IO.File]::Move($temporary,$Path)
}
# Emit only fixed native call signatures. The query never compiles C# or
# accepts executable source from the pipe.
function Read-LightweightNative {
  if($script:lightweightNative) { return $script:lightweightNative }
  $assembly=[AppDomain]::CurrentDomain.DefineDynamicAssembly(
    [Reflection.AssemblyName]::new('EsterMetadata'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
  $module=$assembly.DefineDynamicModule('EsterMetadata')
  $type=$module.DefineType('EsterMetadata',[Reflection.TypeAttributes]'Public, Sealed, Abstract')
  $flags=[Reflection.MethodAttributes]'Public, Static, PinvokeImpl'
  $calls=@(
    @{name='GetDoubleClickTime';dll='user32.dll';result=[uint32];args=[type[]]@()}
    @{name='GetSystemMetrics';dll='user32.dll';result=[int];args=[type[]]@([int])}
    @{name='GetLogicalProcessorInformationEx';dll='kernel32.dll';result=[int];args=[type[]]@([int],[IntPtr],[uint32].MakeByRefType())}
    @{name='IsWow64Process2';dll='kernel32.dll';result=[int];args=[type[]]@([IntPtr],[uint16].MakeByRefType(),[uint16].MakeByRefType())}
  )
  foreach($call in $calls) {
    $method=$type.DefinePInvokeMethod($call.name,$call.dll,$flags,[Reflection.CallingConventions]::Standard,
      $call.result,$call.args,[Runtime.InteropServices.CallingConvention]::Winapi,[Runtime.InteropServices.CharSet]::Auto)
    $method.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)
  }
  $script:lightweightNative=$type.CreateType()
  return $script:lightweightNative
}
function Get-ProcessorTopology {
  $query=(Read-LightweightNative).GetMethod('GetLogicalProcessorInformationEx')
  $parameters=[object[]]@(0,[IntPtr]::Zero,[uint32]0)
  [void]$query.Invoke($null,$parameters)
  $capacity=[int]$parameters[2]
  if($capacity -le 0 -or $capacity -gt 1048576) { throw 'CPU_TOPOLOGY_UNAVAILABLE' }
  $memory=[Runtime.InteropServices.Marshal]::AllocHGlobal($capacity)
  try {
    $parameters[1]=$memory
    if(!$query.Invoke($null,$parameters) -or $parameters[2] -gt $capacity) { throw 'CPU_TOPOLOGY_UNAVAILABLE' }
    $cores=0; $logical=0
    $groupSize=[IntPtr]::Size+8
    for($offset=0;$offset -lt $parameters[2];$offset+=$size) {
      $row=[IntPtr]::Add($memory,$offset)
      if($parameters[2]-$offset -lt 32) { throw 'CPU_TOPOLOGY_INVALID' }
      $size=[Runtime.InteropServices.Marshal]::ReadInt32($row,4)
      $groups=[Runtime.InteropServices.Marshal]::ReadInt16($row,30)
      if($groups -le 0 -or $size -lt 32+$groups*$groupSize -or $size -gt $parameters[2]-$offset) { throw 'CPU_TOPOLOGY_INVALID' }
      $cores++
      for($group=0;$group -lt $groups;$group++) {
        for($byte=0;$byte -lt [IntPtr]::Size;$byte++) {
          $mask=[int][Runtime.InteropServices.Marshal]::ReadByte($row,32+$group*$groupSize+$byte)
          while($mask) { $logical++; $mask=$mask -band ($mask-1) }
        }
      }
    }
    @{NumberOfCores=$cores;NumberOfLogicalProcessors=$logical}
  } finally { [Runtime.InteropServices.Marshal]::FreeHGlobal($memory) }
}
function Invoke-OwnerRequest($request) {
try {
  if($request.action -eq 'pointer-settings') {
    $native=Read-LightweightNative
    @{doubleClickMs=$native.GetMethod('GetDoubleClickTime').Invoke($null,@());doubleClickWidth=$native.GetMethod('GetSystemMetrics').Invoke($null,@(36));doubleClickHeight=$native.GetMethod('GetSystemMetrics').Invoke($null,@(37))} | ConvertTo-Json -Compress; return
  }
  if($request.action -eq 'cpu-resources') {
    $cpu=Get-ProcessorTopology
    try {
      $machine=[object[]]@([IntPtr](-1),[uint16]0,[uint16]0)
      if((Read-LightweightNative).GetMethod('IsWow64Process2').Invoke($null,$machine)) {
        $cpu.NativeMachine=$machine[2]
      }
    } catch { } # Older Windows can report topology without architecture.
    $cpu | ConvertTo-Json -Compress; return
  }
  if(!('ESProcessOwner' -as [type])) {
    $assembly=Join-Path $PSScriptRoot 'windows-process-identity.dll'
    if(!(Test-Path -LiteralPath $assembly -PathType Leaf)) { throw 'WINDOWS_IDENTITY_ASSEMBLY_MISSING' }
    [void][Reflection.Assembly]::LoadFrom($assembly)
  }
  $machine = (Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Cryptography' -Name MachineGuid).MachineGuid
  if($request.action -eq 'host') { @{ hostId=$machine; bootId=[ESProcessOwner]::BootId() } | ConvertTo-Json -Compress; return }
  if($request.action -eq 'writer-owners') {
    $processes=@([ESProcessOwner]::InspectWriters([uint32[]]@($request.pids)))
    @{hostId=$machine;computerName=[Environment]::MachineName;bootId=[ESProcessOwner]::BootId();processes=$processes} | ConvertTo-Json -Depth 8 -Compress; return
  }
  if($request.action -eq 'inspect') { $result=[ESProcessOwner]::Inspect([uint32]$request.pid); $result['hostId']=$machine; $result | ConvertTo-Json -Depth 24 -Compress; return }
  if($request.action -eq 'owned-windows') {
    $expected=$request.identity
    if(!$expected -or $expected.native.kind -ne 'windows-job-v1' -or $expected.hostId -ne $machine -or $expected.bootId -ne [ESProcessOwner]::BootId() -or !$expected.argv) {
      @{status='unknown';reason='OWNED_WINDOW_IDENTITY_UNVERIFIED';windows=@()} | ConvertTo-Json -Compress; return
    }
    $result=[ESProcessOwner]::OwnedWindows([uint32]$expected.pid,[string]$expected.creationFileTime,[string]$expected.startedAt,[string]$expected.userId,[string]$expected.executableIdentity,[string]$expected.commandLine,[string]$expected.bootId,[string[]]$expected.argv,[string]$expected.native.jobName)
    $result | ConvertTo-Json -Depth 24 -Compress; return
  }
  if($request.action -eq 'owned-native-windows') {
    $expected=$request.identity
    if(!$expected -or $expected.native.kind -ne 'windows-job-v1' -or $expected.hostId -ne $machine -or $expected.bootId -ne [ESProcessOwner]::BootId() -or !$expected.argv) {
      @{status='unknown';reason='NATIVE_WINDOW_IDENTITY_UNVERIFIED';windows=@()} | ConvertTo-Json -Compress; return
    }
    $result=[ESProcessOwner]::OwnedNativeWindows([uint32]$expected.pid,[string]$expected.creationFileTime,[string]$expected.startedAt,[string]$expected.userId,[string]$expected.executableIdentity,[string]$expected.commandLine,[string]$expected.bootId,[string[]]$expected.argv,[string]$expected.native.jobName,[string]$request.nativeExecutable)
    $result | ConvertTo-Json -Depth 24 -Compress; return
  }
  if($request.action -eq 'job') {
    if($request.hostId -ne $machine -or $request.bootId -ne [ESProcessOwner]::BootId()) { @{status='conflict';reason='HOST_OR_BOOT_MISMATCH'} | ConvertTo-Json -Compress; return }
    $result=[ESProcessOwner]::Job($request.jobName,[bool]$request.stop)
    if($request.stop -and $result.activeProcesses -eq 0 -and $result.status -eq 'dead') {
      $end=@{launchId=$request.launchId;jobName=$request.jobName;verified=$true;activeProcesses=0;endedAt=[DateTime]::UtcNow.ToString('o');method='TerminateJobObject-then-query-zero'}
      if(!(Test-Path -LiteralPath $request.treeEndPath)) { try { Publish-Once $request.treeEndPath $end } catch { if(!(Test-Path -LiteralPath $request.treeEndPath)) { throw } } }
    }
    $result | ConvertTo-Json -Depth 24 -Compress; return
  }
  if($request.action -ne 'launch') { throw 'UNSUPPORTED_ACTION' }
  $command=$request.command
  $environment=@{}
  Get-ChildItem Env: | ForEach-Object { $environment[$_.Name]=$_.Value }
  if($command.env) { $command.env.PSObject.Properties | ForEach-Object { $environment[$_.Name]=[string]$_.Value } }
  $environmentBlock=(($environment.Keys | Sort-Object | ForEach-Object { $_ + '=' + $environment[$_] }) -join "`0") + "`0`0"
  $owner=[ESProcessOwner]::Launch($command.executable,[string[]]$command.args,$command.cwd,$environmentBlock,$command.stdinPath,$command.stdoutPath,$command.stderrPath,$request.jobName,[string]$command.argumentSerialization)
  try {
    $identity=$owner.Identity; $identity['instanceId']=$request.instanceId; $identity['hostId']=$machine
    $identity['native']=@{ kind='windows-job-v1';jobName=$request.jobName;launchId=$request.launchId;evidencePath=$request.evidencePath;bootId=$identity.bootId;helperPid=$PID;cwdEvidence=@{path=$command.cwd;kind='frozen-createprocess-argument'};commandLine=$identity.commandLine;creationFileTime=$identity.creationFileTime;jobPolicy='no-breakaway-no-kill-on-close' }
    if($command.argumentSerialization) { $identity['native']['argumentSerialization']=$command.argumentSerialization }
    $receipt=@{pid=$owner.Pid;identity=$identity;treeIdentity=$identity.native;launchEvidence=@{version=1;launchId=$request.launchId;jobName=$request.jobName;launchedAt=[DateTime]::UtcNow.ToString('o');command=$command;identity=$identity;method='CreateProcess-suspended-AssignJob-resume';helperPid=$PID}}
    Publish-Once $request.evidencePath $receipt
    $rootWritten=$false
    do {
      if(!$rootWritten -and $owner.RootEnded()) { Publish-Once $request.rootEndPath @{launchId=$request.launchId;jobName=$request.jobName;pid=$owner.Pid;creationFileTime=$identity.creationFileTime;exitCode=$owner.ExitCode();endedAt=[DateTime]::UtcNow.ToString('o')}; $rootWritten=$true }
      $active=$owner.Active()
      if($active -eq 0) { if(!$rootWritten) { Publish-Once $request.rootEndPath @{launchId=$request.launchId;jobName=$request.jobName;pid=$owner.Pid;creationFileTime=$identity.creationFileTime;exitCode=$owner.ExitCode();endedAt=[DateTime]::UtcNow.ToString('o')} }; Publish-Once $request.treeEndPath @{launchId=$request.launchId;jobName=$request.jobName;verified=$true;activeProcesses=0;endedAt=[DateTime]::UtcNow.ToString('o')}; break }
      Start-Sleep -Milliseconds 100
    } while($true)
  } finally { $owner.Dispose() }
} catch {
  $failure=@{status='unknown';code='WINDOWS_IDENTITY_HELPER_FAILED';message=$_.Exception.Message}
  if($request.action -eq 'launch' -and !(Test-Path -LiteralPath $request.evidencePath)) { try { Publish-Once ($request.evidencePath + '.error.json') $failure } catch {} }
  $failure | ConvertTo-Json -Compress
  if(!$Service) { exit 1 }
}
}

if($Service) {
  while($null -ne ($line=[Console]::ReadLine())) {
    try {
      $request=$line | ConvertFrom-Json
      if($request.action -eq 'launch') { throw 'SERVICE_LAUNCH_REFUSED' }
      $reply=Invoke-OwnerRequest $request
      [Console]::WriteLine([string]$reply)
    } catch {
      [Console]::WriteLine('{"status":"unknown","reason":"IDENTITY_HELPER_INVALID_REQUEST"}')
    }
  }
} else {
  $request = if($RequestPath) { Get-Content -LiteralPath $RequestPath -Raw -Encoding UTF8 | ConvertFrom-Json } else { [Console]::In.ReadToEnd() | ConvertFrom-Json }
  Invoke-OwnerRequest $request
}
