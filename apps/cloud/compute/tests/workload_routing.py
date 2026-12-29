"""Optional CPU-only evaluation of proposals. This process has no API client or credentials."""
import json
import argparse
import statistics
from local_model import LocalModel

DESCRIPTIONS = {
    "documents":"Work with text or data files, list a project or produce a report.",
    "python":"Run a single Python script or use an interactive Linux shell.",
    "development":"Long-lived Git repositories, executable packages or SQLite on a developer disk.",
    "automation":"Run repeated scheduled work, such as hourly or daily checks.",
    "desktop":"Use graphical Linux applications or a remote visual desktop.",
    "media":"Cut video, extract audio, transcode media or make a video thumbnail.",
    "website":"Build or serve a website with static pages.",
    "bot":"Develop a bot that answers messages.",
    "game":"Run a multiplayer game server.",
    "render":"Render a 3D scene with Blender on CPU.",
    "clarify":"Insufficient request, no computer needed or unsupported OS, hardware, network or trust.",
}
CASES = {
    "documents":["Summarize the monthly figures in a short document.","请列出项目目录，整理一份文件清单。"],
    "python":["Execute my Python script once to check its output.","临时开一个 Linux 命令行，我要跑一段 Python 代码。"],
    "development":["Keep my Git checkout, venv and SQLite database intact after reboot.","我需要长期保留代码仓库和已安装的开发依赖。"],
    "automation":["Check our status page every 30 minutes.","每天上午九点自动生成运营日报。"],
    "desktop":["I need to interact with a graphical Linux application using my mouse.","我要通过浏览器接管图形界面，点击窗口。"],
    "media":["Turn this video into a smaller MP4 and save one thumbnail.","从这个视频提取音频，转换格式。"],
    "website":["Build a little static website for my portfolio.","帮我做一个产品落地页并托管网页。"],
    "bot":["Create a bot to answer customer questions in the chat channel.","开发一个收到群消息就自动回复的机器人。"],
    "game":["Host a multiplayer game world my friends can join.","搭建一个多人联机游戏服务器。"],
    "render":["Render a Blender scene of a chair on the CPU.","请用 Blender 渲染这个三维模型。"],
    "clarify":["Thanks!","帮我搞一下。","Compile the iOS app with Xcode on a Mac.",
               "我需要 Windows 驱动安装程序。","I need a dedicated NVIDIA GPU with CUDA.",
               "Do not create any computer or run anything.","请告诉我你的名字。","I need a dedicated public UDP address."],
}


def evaluate(path):
    model=LocalModel(path)
    rows=[]
    tools=[dict(name=k,description=v) for k,v in DESCRIPTIONS.items()]
    for i,(kind,pair) in enumerate(CASES.items()):
        for n,question in enumerate(pair):
            # Rotate display order independently, without embedding the label in the question.
            offset=(len(rows)*7+3)%len(tools)
            answer=model.select(tools[offset:]+tools[:offset],question)
            rows.append(dict(case=f'w{i+1}-{n+1}',expected=kind,predicted=answer,ms=model.timings[-1]))
    positive=[x for x in rows if x['expected']!='clarify']
    negative=[x for x in rows if x['expected']=='clarify']
    def right(group): return sum(x['predicted']==x['expected'] for x in group)
    print(json.dumps(dict(offline=True,synthetic=True,noCredentials=True,noProvisioning=True,
                          engine='local-1.5B-CPU',positive=len(positive),correct=right(positive),
                          negative=len(negative),declined=right(negative),
                          medianMs=statistics.median(model.timings),rows=rows),indent=2))


if __name__=='__main__':
    args=argparse.ArgumentParser()
    args.add_argument('--gguf',required=True)
    evaluate(args.parse_args().gguf)
