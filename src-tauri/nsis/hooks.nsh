; MeHome 安装钩子（Tauri NSIS installerHooks）
;
; 1.3.32 起应用的显示名从「米家Desktop」改成 MiHome-win，1.8.4 起改成 MeHome。
; 旧版安装留下的快捷方式不会自己消失，升级后桌面上还挂着旧名字的图标，
; 这里在安装完成后把它们清掉。
;
; 应用内更新走的是 tauri-plugin-updater：它用 `/S /UPDATE` 启动安装包，而 Tauri 的
; NSIS 模板在更新模式下会直接跳过快捷方式创建（CreateOrUpdateStartMenuShortcut /
; CreateOrUpdateDesktopShortcut 遇到 $UpdateMode = 1 就 Return），因为它假定旧图标
; 还在。改名之后旧图标既不会被自动改名，又会被下面这段清理删掉，用户升级完就一个
; 图标都没有了。所以更新模式下由这里补建新名字的快捷方式。

!macro NSIS_HOOK_POSTINSTALL
  Delete "$DESKTOP\米家Desktop.lnk"
  Delete "$SMPROGRAMS\米家Desktop.lnk"
  Delete "$SMPROGRAMS\米家Desktop\米家Desktop.lnk"
  RMDir "$SMPROGRAMS\米家Desktop"
  Delete "$DESKTOP\MiHome-win.lnk"
  Delete "$SMPROGRAMS\MiHome-win.lnk"
  Delete "$SMPROGRAMS\MiHome-win\MiHome-win.lnk"
  RMDir "$SMPROGRAMS\MiHome-win"

  ; 更新模式（以及显式要求不建图标的 /NS 之外的场景）下补建新名字的快捷方式。
  ${If} $UpdateMode = 1
  ${AndIf} $NoShortcutMode <> 1
    ${IfNot} ${FileExists} "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ${EndIf}
    ${IfNot} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
      CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}
!macroend
