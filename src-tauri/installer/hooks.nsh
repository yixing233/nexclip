!macro NSIS_HOOK_PREINSTALL
  ; Wait for the updating client to finish saving and release its files.
  ${If} $UpdateMode = 1
    ${GetOptions} $InstallerArgs "/NEXCLIP_PID=" $0
    ${IfNot} ${Errors}
      System::Call 'kernel32::OpenProcess(i 0x00100000, i 0, i r0) p.r1'
      ${If} $1 != 0
        System::Call 'kernel32::WaitForSingleObject(p r1, i 30000) i.r2'
        System::Call 'kernel32::CloseHandle(p r1)'
        ${If} $2 != 0
          Abort
        ${EndIf}
      ${EndIf}
    ${EndIf}
    ClearErrors
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; Preserve startup during updates and remove only this installation's command.
  ${If} $UpdateMode <> 1
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "NexClip"
    StrCmp $0 '$\"$INSTDIR\${MAINBINARYNAME}.exe$\" --autostart' 0 +2
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "NexClip"
  ${EndIf}
!macroend
