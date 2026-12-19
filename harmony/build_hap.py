# -*- coding: utf-8 -*-
"""编译鸿蒙 HAP（通讯录同步版）。

沿用「家人远程协助」任务已验证的做法：
Git Bash 会把 PATH 里的 Windows 路径改写成 POSIX 形式，hvigor 内部 spawn("java")
会报 "spawn java ENOENT"，所以用 Python 直接 spawn，不做路径改写，
且 JAVA_HOME 必须是 Windows 反斜杠路径。

前置（一次性）：
  1. 已安装 DevEco 命令行工具 D:\\HarmonyOS\\command-line-tools
  2. 已用 JDK17（toolchain/jdk/jdk-17）
  3. 已生成 signing/profile.p7b（apl=system_basic，才能拿到通讯录受限权限）
"""
import subprocess
import os
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
# JDK 优先复用「家人远程协助」任务里的 toolchain
JDK_CANDIDATES = [
    r"F:\WorkBuddy\2026-12-16-12-46-17\remote-control\toolchain\jdk\jdk-17",
    os.path.join(ROOT, "..", "toolchain", "jdk", "jdk-17"),
]
CLT = r"D:\HarmonyOS\command-line-tools"
SDK = os.path.join(CLT, "sdk")
HVIGOR_JS = os.path.join(CLT, "hvigor", "bin", "hvigorw.js")
LOG = os.path.join(ROOT, "build_hap.log")


def pick_jdk():
    for p in JDK_CANDIDATES:
        if os.path.isfile(os.path.join(p, "bin", "java.exe")):
            return os.path.abspath(p)
    raise SystemExit("找不到 JDK17，请放到 toolchain/jdk/jdk-17 或改 JDK_CANDIDATES")


JAVA = pick_jdk()

env = os.environ.copy()
env["JAVA_HOME"] = JAVA
env["DEVECO_SDK_HOME"] = SDK
env["OHOS_SDK_HOME"] = SDK
env["HOS_SDK_HOME"] = SDK
env["PATH"] = os.path.join(JAVA, "bin") + ";" + os.path.join(CLT, "hvigor", "bin") + ";" + env.get("PATH", "")

cmd = ["node", HVIGOR_JS, "assembleHap", "--no-daemon"]
p = subprocess.run(cmd, cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
raw = p.stdout
txt = None
for enc in ("utf-8", "gbk", "utf-16"):
    try:
        txt = raw.decode(enc)
        break
    except Exception:
        continue
if txt is None:
    txt = raw.decode("utf-8", "replace")
with open(LOG, "w", encoding="utf-8") as f:
    f.write(txt)

keep = []
for line in txt.splitlines():
    if any(k in line for k in ("ERROR", "BUILD ", "Finished", "error:", "SignHap", "PackageHap",
                               "assembleHap", "warning:", "BUILD SUCCESSFUL", "BUILD FAILED")):
        keep.append(line)
print("\n".join(keep[-60:]), flush=True)
print("EXIT hap =", p.returncode, flush=True)
sys.exit(p.returncode)
