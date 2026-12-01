; Inno Setup script for the Captionist .exe installer.
; Build with: iscc /DSourceRoot=..\.. captionist-setup.iss
;
; Installs into the per-user CEP extension folder, so no admin rights and no
; UAC prompt. The panel shows up under Window > Extensions after a restart.

#ifndef SourceRoot
  #define SourceRoot "..\.."
#endif
#ifndef AppVersion
  #define AppVersion "0.3.2"
#endif

#define AppName     "Captionist"
#define AppPublisher "NiteRix"
#define ExtensionId "com.niterix.captionist"

[Setup]
AppId={{41C2E7B5-8D3A-4F16-9B72-0E5A4C1D8F93}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={userappdata}\Adobe\CEP\extensions\{#ExtensionId}
DisableDirPage=yes
DisableProgramGroupPage=yes
UsePreviousAppDir=no
PrivilegesRequired=lowest
OutputDir={#SourceRoot}\dist
OutputBaseFilename=Captionist-{#AppVersion}-Setup
; Small on purpose: the 640 MB speech model is downloaded while installing,
; from the [Code] below, instead of being packed in here.
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName={#AppName} for Premiere Pro
AppSupportURL=https://github.com/NiteRix/Captionist
AppUpdatesURL=https://github.com/NiteRix/Captionist/releases

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Files]
Source: "{#SourceRoot}\extension\*"; DestDir: "{app}"; Excludes: "models\*"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#SourceRoot}\README.md"; DestDir: "{app}"; Flags: ignoreversion
; The speech model, fetched into {tmp} by the download page before this runs.
; A file that is already installed and complete is not fetched again, and one
; that could not be fetched is skipped: the panel then offers to get it.
Source: "{tmp}\encoder.int8.onnx"; DestDir: "{app}\models\parakeet-tdt-0.6b-v3"; ExternalSize: 652282294; Flags: external skipifsourcedoesntexist ignoreversion
Source: "{tmp}\decoder.int8.onnx"; DestDir: "{app}\models\parakeet-tdt-0.6b-v3"; ExternalSize: 11845274; Flags: external skipifsourcedoesntexist ignoreversion
Source: "{tmp}\joiner.int8.onnx"; DestDir: "{app}\models\parakeet-tdt-0.6b-v3"; ExternalSize: 6355277; Flags: external skipifsourcedoesntexist ignoreversion
Source: "{tmp}\tokens.txt"; DestDir: "{app}\models\parakeet-tdt-0.6b-v3"; ExternalSize: 93939; Flags: external skipifsourcedoesntexist ignoreversion

[InstallDelete]
; Left over from earlier versions.
Type: files; Name: "{app}\js\denoise.js"
Type: files; Name: "{app}\bin\whisper-cli.exe"
Type: files; Name: "{app}\js\models.js"
Type: files; Name: "{app}\js\whisper.js"

[Registry]
; CEP refuses to load unsigned extensions unless debug mode is on. One key per
; CEP generation, covering Premiere Pro CC 2015 through current releases.
Root: HKCU; Subkey: "Software\Adobe\CSXS.6";  ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Adobe\CSXS.7";  ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Adobe\CSXS.8";  ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Adobe\CSXS.9";  ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Adobe\CSXS.10"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Adobe\CSXS.11"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Adobe\CSXS.12"; ValueType: string; ValueName: "PlayerDebugMode"; ValueData: "1"; Flags: uninsdeletevalue

[UninstallDelete]
Type: filesandordirs; Name: "{app}\bin"
Type: filesandordirs; Name: "{app}\models"
Type: dirifempty; Name: "{app}"

[Code]
const
  // NVIDIA Parakeet TDT 0.6B v3 (CC-BY-4.0), int8 ONNX export by sherpa-onnx.
  // Tried in order. Must match SOURCES in extension/js/parakeet.js.
  Source1 = 'https://github.com/NiteRix/Captionist/releases/download/model-parakeet-tdt-0.6b-v3/';
  Source2 = 'https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/main/';
  ModelDir = '{app}\models\parakeet-tdt-0.6b-v3\';

var
  DownloadPage: TDownloadWizardPage;
  Need: TStringList;

function OnDownloadProgress(const Url, FileName: String; const Progress, ProgressMax: Int64): Boolean;
begin
  Result := True;
end;

procedure InitializeWizard;
begin
  DownloadPage := CreateDownloadPage('Downloading the speech model',
    'Captionist transcribes on this PC, so it needs its speech model: about 640 MB, once.',
    @OnDownloadProgress);
end;

// Queues a file unless the installed copy is already complete. Every file
// that is fetched is checked against its SHA-256 before it is used.
procedure Want(const Name, Sha: String; Size: Integer);
var
  Got: Integer;
begin
  if FileSize(ExpandConstant(ModelDir) + Name, Got) and (Got = Size) then
    Log('Already installed: ' + Name)
  else
    Need.Add(Name + '|' + Sha);
end;

function TryFrom(const Base: String; var Err: String): Boolean;
var
  I, P: Integer;
  S: String;
begin
  DownloadPage.Clear;
  for I := 0 to Need.Count - 1 do
  begin
    S := Need[I];
    P := Pos('|', S);
    DownloadPage.Add(Base + Copy(S, 1, P - 1), Copy(S, 1, P - 1), Copy(S, P + 1, Length(S)));
  end;
  try
    DownloadPage.Download;
    Result := True;
  except
    Err := GetExceptionMessage;
    Log('Download from ' + Base + ' failed: ' + Err);
    Result := False;
  end;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Err1, Err2: String;
begin
  Result := True;
  if CurPageID <> wpReady then exit;

  Need := TStringList.Create;
  Want('encoder.int8.onnx', '1afbe69c1ffdabee94755f42e4daf1d93549131a3da11356bda84fcef0f2c479', 652282294);
  Want('decoder.int8.onnx', '0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5', 11845274);
  Want('joiner.int8.onnx', 'cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98', 6355277);
  Want('tokens.txt', 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d', 93939);
  if Need.Count = 0 then exit;

  DownloadPage.Show;
  try
    if not TryFrom(Source1, Err1) then
      if DownloadPage.AbortedByUser then
        Log('Model download cancelled.')
      else if not TryFrom(Source2, Err2) then
        if not DownloadPage.AbortedByUser then
          SuppressibleMsgBox('The speech model could not be downloaded right now:' + #13#10 + #13#10 +
            Err1 + #13#10 + Err2 + #13#10 + #13#10 +
            'Captionist will install anyway. Open it in Premiere and press ' +
            '"Download the speech model" when you are online.',
            mbInformation, MB_OK, IDOK);
  finally
    DownloadPage.Hide;
  end;
end;

function InitializeSetup(): Boolean;
var
  Running: Boolean;
  ResultCode: Integer;
begin
  Result := True;
  Running := Exec('cmd.exe',
    '/c tasklist /fi "imagename eq Adobe Premiere Pro.exe" | find /i "Adobe Premiere Pro.exe"',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0);
  if Running then
    SuppressibleMsgBox('Premiere Pro is currently open.' + #13#10 + #13#10 +
           'Captionist will install fine, but the panel only appears after you ' +
           'restart Premiere Pro.', mbInformation, MB_OK, IDOK);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
    SuppressibleMsgBox('Captionist is installed.' + #13#10 + #13#10 +
           'Restart Premiere Pro and open it from:' + #13#10 +
           '    Window  >  Extensions  >  Captionist' + #13#10 + #13#10 +
           'Press Transcribe sequence and it runs entirely on this PC.',
           mbInformation, MB_OK, IDOK);
end;
