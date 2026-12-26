; Installs the app for this user, with no administrator prompt. The app updates itself in place, so its folder must stay writable.
; makensis -DPROGRAM=<Nako.exe> -DOUT=<setup.exe> installer.nsi
Unicode true
!include MUI2.nsh
!include LogicLib.nsh
Name "Nako"
OutFile "${OUT}"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\Nako"
SetCompressor /SOLID lzma
AutoCloseWindow true
ShowInstDetails nevershow
ShowUninstDetails nevershow
!define ENTRY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Nako"
!define MUI_ICON "nako.ico"
!define MUI_UNICON "nako.ico"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

; Nothing to choose, so it opens the app when it is done.
Function .onInstSuccess
  ${IfNot} ${Silent}
    Exec '"$INSTDIR\Nako.exe"'
  ${EndIf}
FunctionEnd

; Asks a window of the app to close, wherever it was started from, and waits up to ten seconds.
!macro CloseWindow TITLE
  StrCpy $1 0
  ${Do}
    FindWindow $0 "BloodUiWindowClass" "${TITLE}"
    ${If} $0 = 0
      ${ExitDo}
    ${EndIf}
    ${If} $1 = 0
      SendMessage $0 ${WM_CLOSE} 0 0 /TIMEOUT=5000
    ${EndIf}
    Sleep 250
    IntOp $1 $1 + 1
  ${LoopUntil} $1 > 40
!macroend
; The app was called Nako Blood at first. That one goes first, because its chat panel was called Nako.
!macro CloseNako
  !insertmacro CloseWindow "Nako Blood"
  !insertmacro CloseWindow "Nako"
  Sleep 500
!macroend

Section
  !insertmacro CloseNako
  SetOutPath "$INSTDIR"
  File "/oname=Nako.exe" "${PROGRAM}"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\Nako.lnk" "$INSTDIR\Nako.exe"
  WriteRegStr HKCU "${ENTRY}" "DisplayName" "Nako"
  WriteRegStr HKCU "${ENTRY}" "DisplayIcon" "$INSTDIR\Nako.exe"
  WriteRegStr HKCU "${ENTRY}" "Publisher" "QuillDev"
  WriteRegStr HKCU "${ENTRY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${ENTRY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${ENTRY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${ENTRY}" "NoModify" 1
  WriteRegDWORD HKCU "${ENTRY}" "NoRepair" 1
SectionEnd

; The login and settings stay, so installing again picks up where it left off.
Section Uninstall
  !insertmacro CloseNako
  Delete "$INSTDIR\Nako.exe"
  Delete "$INSTDIR\Nako.exe.old"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\Nako.lnk"
  DeleteRegKey HKCU "${ENTRY}"
SectionEnd
