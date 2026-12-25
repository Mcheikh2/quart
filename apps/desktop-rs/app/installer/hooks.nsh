; Quart's additions to Tauri's NSIS installer (tauri.conf.json, bundle > windows > nsis > installerHooks).
; Saved as UTF-8 with a BOM, so NSIS reads the French messages right.
;
; An antivirus can block or remove Quart's files while they are written or deleted (one
; did on the walkthrough PC, see docs/desktop-walkthrough.md). Left alone, the installer then
; ends with success without Quart.exe, and an uninstall can leave files behind without a word.
; Both now say so: a message (skipped with /S) and exit code 2. With /S only the installer's exit
; code reaches the caller: the uninstaller's runs in its own copy in %TEMP%, so
; scripts/check-uninstall.ps1 looks for leftovers instead.

!macro quartFail message
  MessageBox MB_OK|MB_ICONSTOP "${message}" /SD IDOK
  SetErrorLevel 2
!macroend

; After the files, shortcuts and registry entries: refuse to report success without the app and
; its uninstaller.
!macro NSIS_HOOK_POSTINSTALL
  ${IfNot} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
  ${OrIfNot} ${FileExists} "$INSTDIR\uninstall.exe"
    !insertmacro quartFail "Quart could not be installed completely: some of its files could not be written in $INSTDIR. An antivirus may have blocked them.$\r$\n$\r$\nQuart n'a pas pu être installé entièrement : certains de ses fichiers n'ont pas pu être écrits dans $INSTDIR. Un antivirus les a peut-être bloqués."
    Quit
  ${EndIf}
!macroend

; Removing Quart removes its data too: a sign-in and pictures of the screen would stay behind. Tauri's
; page asks with a box, "Delete the application data", that nobody has ticked; here it is ticked
; beforehand, so the page says what will happen. Unticked, the data stays.
; - Not when a newer installer opened by hand offers to uninstall the old version first, which is
;   the preselected choice: the data is for the version that follows, and deleting it would lose the
;   hours not sent yet. That installer runs uninstall.exe where it is, while an uninstall asked for
;   in Windows runs as a copy with another name.
; - Quart's own update runs the installer with /UPDATE, and Tauri then never deletes the data.
!macro quartDeleteDataByDefault
  ${If} $EXEFILE != "uninstall.exe"
    StrCpy $DeleteAppDataCheckboxState 1
  ${EndIf}
!macroend

; Tauri declares the variable just before this page and has no hook between them and the start of the
; uninstaller, so this is Modern UI's own macro for the page, with one function before it. A variable
; that Tauri renames stops the build.
!macroundef MUI_UNPAGE_CONFIRM
!macro MUI_UNPAGE_CONFIRM
  Function un.quartInit
    !insertmacro quartDeleteDataByDefault
  FunctionEnd
  !insertmacro MUI_UNPAGE_INIT
  !insertmacro MUI_PAGEDECLARATION_CONFIRM
!macroend
!define MUI_CUSTOMFUNCTION_UNGUIINIT un.quartInit

; With /S there is no page, and nothing above has run.
!macro NSIS_HOOK_PREUNINSTALL
  ${If} ${Silent}
    !insertmacro quartDeleteDataByDefault
  ${EndIf}
!macroend

; The folder's name is spelled out in every removal, so nothing else can ever be deleted. A page
; of Quart's that has just been closed may hold its files for a moment, and Tauri tries only once:
; try again for five seconds.
!macro quartRemoveData folder
  ${For} $R0 1 10
    RMDir /r "${folder}"
    ${IfNot} ${FileExists} "${folder}\*.*"
      ${Break}
    ${EndIf}
    Sleep 500
  ${Next}
!macroend

; Runs once Tauri's uninstall section has deleted the files.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
  ${AndIf} $DeleteAppDataCheckboxState = 1
    ; The app's data: the sign-in, changes not sent yet, screenshots not uploaded yet. Tauri names
    ; both folders after the identifier; the build stops here if that ever changes.
    !if "${BUNDLEID}" != "com.quart.desktop"
      !error "The identifier changed: update the data folders in installer/hooks.nsh"
    !endif
    SetShellVarContext current
    !insertmacro quartRemoveData "$APPDATA\com.quart.desktop"
    ; What the window's browser keeps (WebView2).
    !insertmacro quartRemoveData "$LOCALAPPDATA\com.quart.desktop"
    ; Where Quart was installed and in which language, kept by Tauri for a next time.
    DeleteRegKey HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"
  ${EndIf}

  ; Only Quart's own files: the person may have picked a folder that holds other things. A newer
  ; installer removes uninstall.exe itself after running it.
  ${If} $UpdateMode <> 1
  ${AndIf} $EXEFILE != "uninstall.exe"
    ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    ${OrIf} ${FileExists} "$INSTDIR\uninstall.exe"
      !insertmacro quartFail "Some of Quart's files could not be removed from $INSTDIR. An antivirus may have blocked the uninstaller. You can delete ${MAINBINARYNAME}.exe and uninstall.exe there yourself.$\r$\n$\r$\nCertains fichiers de Quart n'ont pas pu être supprimés de $INSTDIR. Un antivirus a peut-être bloqué la désinstallation. Vous pouvez y supprimer ${MAINBINARYNAME}.exe et uninstall.exe vous-même."
    ${EndIf}
  ${EndIf}
!macroend
