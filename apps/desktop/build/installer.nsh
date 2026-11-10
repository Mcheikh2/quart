; Quart's additions to electron-builder's NSIS installer (it picks up build/installer.nsh).
; Saved as UTF-8 with a BOM, so NSIS reads the French messages right.
;
; An antivirus can block or remove Quart's files while they are written or deleted (one
; did on the walkthrough PC, see docs/desktop-walkthrough.md). Left alone, the installer then
; exits with success without Quart.exe, and an uninstall can leave files behind without a word.
; Both now say so: a message (skipped with /S) and exit code 2. With /S only the installer's
; exit code reaches the caller: the uninstaller's runs in its own copy in %TEMP%, so
; scripts/check-uninstall.ps1 looks for leftovers instead.

!macro quartFail message
  MessageBox MB_OK|MB_ICONSTOP "${message}" /SD IDOK
  SetErrorLevel 2
!macroend

; Per user only (electron-builder.yml perMachine: false): skip the install-mode page, which would
; offer "Anyone who uses this computer". electron-builder looks for this macro as
; "customInstallmode" but inserts "customInstallMode"; the alias makes it work whether or not
; NSIS compares macro names with case.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend
!ifmacrondef customInstallmode
  !macro customInstallmode
    !insertmacro customInstallMode
  !macroend
!endif

; After the files, shortcuts and registry entries: refuse to report success without the app and
; its uninstaller.
!macro customInstall
  ${IfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ${OrIfNot} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
    !insertmacro quartFail "Quart could not be installed completely: some of its files could not be written in $INSTDIR. An antivirus may have blocked them.$\r$\n$\r$\nQuart n'a pas pu être installé entièrement : certains de ses fichiers n'ont pas pu être écrits dans $INSTDIR. Un antivirus les a peut-être bloqués."
    Quit
  ${EndIf}
!macroend

; Runs after electron-builder's uninstall section has deleted the files. Never during an update
; (electron-builder runs the old uninstaller with --updated), so an update keeps the data.
; Caveat: with oneClick: true electron-builder's section ends with quitSuccess and this section
; never runs; electron-builder.yml keeps oneClick: false.
!macro customUnInstallSection
  Section "un.quartAfterUninstall"
    ${IfNot} ${isUpdated}
      ; Electron keeps its data per user, even for an all-users install.
      ${If} $installMode == "all"
        SetShellVarContext current
      ${EndIf}

      ; The app's data: the sign-in, changes not sent yet, screenshots not uploaded yet. Electron
      ; names the folder after package.json's name (electron-builder's APP_PACKAGE_NAME); it is
      ; spelled out here so nothing else can ever be deleted, and the build stops on a rename.
      !ifdef APP_PACKAGE_NAME
        !if "${APP_PACKAGE_NAME}" != "@quart\desktop"
          !error "The package was renamed: update the app data folder in build/installer.nsh"
        !endif
      !endif
      RMDir /r "$APPDATA\@quart\desktop"
      ; Its scope folder, only when empty (no /r).
      RMDir "$APPDATA\@quart"

      ; The installer's copy of itself for differential updates (about 130 MB), which
      ; electron-builder's uninstaller leaves behind. /r for electron-updater's pending folder.
      !ifdef APP_INSTALLER_STORE_FILE
        Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
        ${GetParent} "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}" $R0
        ${If} $R0 != ""
        ${AndIf} $R0 != "$LOCALAPPDATA"
          RMDir /r "$R0"
        ${EndIf}
      !endif

      ${If} $installMode == "all"
        SetShellVarContext all
      ${EndIf}

      ${If} ${FileExists} "$INSTDIR\*.*"
        !insertmacro quartFail "Some of Quart's files could not be removed from $INSTDIR. An antivirus may have blocked the uninstaller. You can delete this folder yourself.$\r$\n$\r$\nCertains fichiers de Quart n'ont pas pu être supprimés de $INSTDIR. Un antivirus a peut-être bloqué la désinstallation. Vous pouvez supprimer ce dossier vous-même."
      ${EndIf}
    ${EndIf}
  SectionEnd
!macroend
