; MeHome 安装钩子（Tauri NSIS installerHooks）
;
; 1.3.32 起应用的显示名从「米家Desktop」改成 MiHome-win，1.8.4 起改成 MeHome。
; 旧版安装留下的快捷方式不会自己消失，升级后桌面上还挂着旧名字的图标。
; 这里在安装完成后把它们清掉，新名字的快捷方式由安装包自己创建。

!macro NSIS_HOOK_POSTINSTALL
  Delete "$DESKTOP\米家Desktop.lnk"
  Delete "$SMPROGRAMS\米家Desktop.lnk"
  Delete "$SMPROGRAMS\米家Desktop\米家Desktop.lnk"
  RMDir "$SMPROGRAMS\米家Desktop"
  Delete "$DESKTOP\MiHome-win.lnk"
  Delete "$SMPROGRAMS\MiHome-win.lnk"
  Delete "$SMPROGRAMS\MiHome-win\MiHome-win.lnk"
  RMDir "$SMPROGRAMS\MiHome-win"
!macroend
