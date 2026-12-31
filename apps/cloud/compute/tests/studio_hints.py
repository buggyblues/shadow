"""Run the actual local hint source on synthetic examples. Use only the
reviewed standalone Ninoid modules, with Node 24+. No project credentials.
"""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

from workload_holdout import HOLDOUT

# Used for regression after errors have been inspected. These examples
# do not measure production accuracy or generalization to unseen requests.
EXTRA = {
  "documents": [
    "整理项目文件，输出目录结构和时间清单",
    "Create a Markdown guide using the attached PDFs",
    "把原始表格里的重复行去掉，输出新表"
  ],
  "python": [
    "我有段 Python 代码，帮我运行一遍",
    "Execute this short benchmark in a terminal",
    "在命令行里试跑一次这个脚本"
  ],
  "development": [
    "我要一个能保留编译环境的工作目录",
    "Set up a workspace with Git and keep my dependencies available for future sessions",
    "开发环境里连一个 SQLite 数据库供调试"
  ],
  "automation": [
    "每周一早晨生成一份周报",
    "Collect these measurements at noon every day",
    "設定定時任務，每天跑兩次"
  ],
  "desktop": [
    "开启图形化环境，让我自己操作",
    "Let me work on a Linux desktop remotely",
    "用鼠标协助操作远程窗口"
  ],
  "media": [
    "合并这两段录音，去掉片头的静音",
    "Convert this video to a thumbnail and a small preview",
    "将这段视频剪辑成一分钟"
  ],
  "website": [
    "Build a homepage for the school robotics club",
    "帮我开发一个照片展示网站",
    "建立社團靜態首頁"
  ],
  "bot": [
    "Create a chat bot that posts updates to our group",
    "托管一个可以查询工单进度的机器人",
    "做一个能处理群聊消息的助手"
  ],
  "game": [
    "给小队搭个可以一起玩的游戏房间",
    "Host a multiplayer server for my friends",
    "部署一個遊戲服讓朋友一起玩"
  ],
  "render": [
    "帮我给模型渲染一张带阴影的效果图",
    "Create a studio shot from my Blender scene",
    "请用 3D 渲染展示产品外观"
  ],
  "clarify": [
    "请把这句话改写一下：运行 Python",
    "执行脚本的功能目前有没有上线？",
    "Don’t start the recurring task",
    "先告诉我开通游戏服需要多少钱",
    "Would a desktop or shell be cheaper?",
    "Deploy a bot that uses the GPU on my own server",
    "我想运行一个支持 macOS 的图形环境",
    "不准生成视频也不要开桌面",
    "帮我对比视频转码和三维渲染的速度",
    "上次你帮我搭建的网站挺好看的",
    "先搭建网站，接下来部署一个客服机器人",
    "给我分别建运行脚本和处理视频的环境",
    "给平板装好操作系统后，启动浏览器",
    "I am writing a tutorial about how to deploy a website",
    "Turn the game server off",
    "给我来一个相同的配置",
    "Can you remind me what time we set up the database?",
    "Create a weekly job, then launch a desktop for me",
    "请提供一个部署机器人的例子",
    "看看能不能帮我下次继续用"
  ]
}

PROGRAM = r"""
import fs from "node:fs";
import {pathToFileURL} from "node:url";
const {computerPurpose}=await import(pathToFileURL(process.argv[1]).href)
const cases=JSON.parse(fs.readFileSync(0,"utf8"))
console.log(JSON.stringify(cases.map(t=>computerPurpose(t)??"clarify")))
"""


def evaluate(path, inputs):
    data = path.read_bytes()
    out = subprocess.run(["node","--input-type=module","-e",PROGRAM,str(path.resolve())],
                         text=True,input=json.dumps(inputs),capture_output=True,check=True,timeout=25)
    results = json.loads(out.stdout)
    assert path.read_bytes() == data and len(results) == len(inputs)
    assert all(label in HOLDOUT for label in results)
    return hashlib.sha256(data).hexdigest(), results


def run():
    args = argparse.ArgumentParser()
    args.add_argument("before",type=Path)
    args.add_argument("after",type=Path)
    options = args.parse_args()
    rows = []
    inputs = []
    for group, samples in (("original", HOLDOUT), ("extension", EXTRA)):
        for label, texts in samples.items():
            for text in texts:
                rows.append(dict(group=group, expected=label))
                inputs.append(text)
    assert len(set(inputs)) == len(inputs)
    hashes = {}
    for role in ("before","after"):
        hashes[role], labels = evaluate(getattr(options,role), inputs)
        for row, label in zip(rows,labels,strict=True):
            row[role] = label
    print(json.dumps(dict(test="studio-hints", offline=True, synthetic=True,
                          reviewedExamples=True, selectionOnly=True, noCredentials=True,
                          sha256=hashes, rows=rows),indent=2,sort_keys=True))


if __name__ == "__main__":
    run()
