' 隐藏启动器：以 SW_HIDE 启动目标程序，使其子进程继承一个「隐藏的控制台」，
' 从而避免 SnowLuma 内部再 fork 时新建出可见的 Windows Terminal / CMD 窗口。
' 用法: wscript //nologo launch-hidden.vbs <target.exe> <workdir> [args...]
Set sh = CreateObject("WScript.Shell")
Set a = WScript.Arguments
If a.Count < 2 Then WScript.Quit 1

target = a(0)
workdir = a(1)

cmd = """" & target & """"
For i = 2 To a.Count - 1
  cmd = cmd & " """ & a(i) & """"
Next

sh.CurrentDirectory = workdir
sh.Run cmd, 0, False
