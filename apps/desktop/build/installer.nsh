; Quart's additions to electron-builder's NSIS installer (it picks up build/installer.nsh).
; Saved as UTF-8 with a BOM, so NSIS reads the French messages right.
;
; An antivirus can block or remove Quart's files while they are written or deleted (one
; did on the walkthrough PC, see docs/desktop-walkthrough.md). Left alone, the installer then
; exits with success without Quart.exe, and an uninstall can leave files behind without a word.
; Both now say so: a message (skipped with /S) and exit code 2.

!macro quartFail message
  MessageBox MB_OK|MB_ICONSTOP "${message}" /SD IDOK
  SetErrorLevel 2
!macroend

; After the files, shortcuts and registry entries: refuse to report success without the app and
; its uninstaller.
!macro customInstall
  ${IfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${OrIfNot} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
    !insertmacro quartFail "Quart could not be installed completely: some of its files could not be written in $INSTDIR. An antivirus may have blocked them.$\r$\n$\r$\nQuart n'a pas pu être installé entièrement : certains de ses fichiers n'ont pas pu être écrits dans $INSTDIR. Un antivirus les a peut-être bloqués."
    Quit
  ${EndIf}
!macroend

; Runs after the uninstall section, which deleted the files and, with deleteAppDataOnUninstall
; (electron-builder.yml), %APPDATA%\@quart\desktop. Never during an update.
!macro customUnInstallSection
  Section "un.quartAfterUninstall"
    ${IfNot} ${isUpdated}
      ; The app data's scope folder is left behind empty: remove it, only when empty (no /r).
      RMDir "$APPDATA\@quart"
      ; The installer keeps a copy of itself here for differential updates (about 130 MB), and
      ; electron-builder's uninstaller leaves it. The name comes from the package name,
      ; @quart/desktop: "<name without / >-updater".
      RMDir /r "$LOCALAPPDATA\@quartdesktop-updater"
      ${If} ${FileExists} "$INSTDIR\*.*"
        !insertmacro quartFail "Some of Quart's files could not be removed from $INSTDIR. An antivirus may have blocked the uninstaller. You can delete this folder yourself.$\r$\n$\r$\nCertains fichiers de Quart n'ont pas pu être supprimés de $INSTDIR. Un antivirus a peut-être bloqué la désinstallation. Vous pouvez supprimer ce dossier vous-même."
      ${EndIf}
    ${EndIf}
  SectionEnd
!macroend
