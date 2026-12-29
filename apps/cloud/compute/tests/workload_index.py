"""Offline comparison. All strings are synthetic. No network or credentials are needed."""
import argparse
import hashlib
import json
from pathlib import Path
import re
from statistics import median
from time import perf_counter

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer
from workload_routing import CASES, DESCRIPTIONS

ort.disable_telemetry_events()
CHECKSUMS = {
    "tokens.json": "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
    "encoder.onnx":"dd476dd0c2514e9b9be83aeb3853fac0763e0bdf4a71645407587d77c48a2d88",
}

# Product descriptions and capability constraints, never labels generated
# from the held-out set. Multiple classes should be clarified, not guessed.
LABELS = {
    "documents": ["文档、表格、文件、数据整理和报告","Summarize files, review a CSV spreadsheet, write a report"],
    "python": ["临时终端执行脚本、Python 计算","Test a script on the command line with Python"],
    "development":["持久化开发环境，有代码仓库、编译器和数据库","Develop source code in a persistent environment with dependencies"],
    "automation":["定时执行、自动化周期任务，按计划运行","Run recurring scheduled jobs every hour or each day"],
    "desktop":["图形化桌面、远程 GUI 操作窗口","Use interactive visual applications in a Linux desktop"],
    "media":["音视频转码、处理媒体和提取片段","Video editing, sound, codecs, and media conversion"],
    "website":["建站、网页发布、应用托管","Build and publish web pages and static websites"],
    "bot":["聊天机器人、处理消息和回答问题","Answer incoming chat messages with a bot"],
    "game":["多人游戏、开服和房间管理","Operate a game server for several players"],
    "render":["三维场景渲染、建模及出图","Turn a 3D project into a rendered image"],
    "clarify":["无法判断或者不需要计算机的任务","No compute environment is needed, unclear request or incompatible hardware"],
}
UNSUPPORTED = r"(?i)\b(?:windows|macos|mac|ios|xcode|nvidia|cuda|gpu|kvm|udp|arm64|rdp|root|privileged|public ip|public address)\b|独立公网|显卡|苹果电脑|管理员权限|公网端口|显存|云手机"
NO_ACTION = r"(?i)\b(?:don't|don't need|do not|without|just explain|no need|not now|nothing|never|cancel|forget|stop|hypothetical|explain|how much|what is|can you explain|thanks)\b|不要|不需要|别开|不用|无需|勿|能不能|是什么|怎么收费|取消|谢谢|不准|只想知道|先不|举例|解释"
MATCHES = {
    "automation":r"cron|schedul|daily|nightly|weekly|hourly|every (?:\d+ |[a-z]+ )?(?:hour|night|day|minute|friday|monday)|每天|每日|每周|每晚|每隔|定时|周期|按时|凌晨|每小时",
    "render":r"blender|3d|三维|渲染|建模",
    "bot":r"\bbot\b|chatbot|assistant to answer|自动回复|聊天机器人|机器人|群消息",
    "game":r"multiplayer|game server|game world|联机|多人游戏|游戏服|开服",
    "website":r"static site|website|web page|webpage|html|landing page|网站|建站|网页|落地页|前端|站点",
    "media":r"video|audio|mp[34]|ffmpeg|transcod|movie|thumbnail|视频|音频|转码|剪辑|缩略图|音轨",
    "desktop":r"graphical|desktop|\bgui\b|mouse|openbox|桌面|图形|窗口|鼠标",
    "development":r"\bgit\b|\.?venv|database|sqlite|repos?itory|checkout|reboot|dependencies|persistent|develop(?:er|ment)|代码|仓库|开发|依赖|数据库|重启|持久|编译|长期",
    "python":r"\bpython\d?\b|shell|terminal|script|bash|\.py\b|终端|命令行|脚本",
    "documents":r"files?|report|sheet|summar|document|csv|text|figures|data|文件|整理|文档|表格|报告|清单|数据|日报",
}


def explicit(text):
    question=text.casefold()
    if re.search(UNSUPPORTED,question) or re.search(NO_ACTION,question):
        return 'clarify'
    applicable=[key for key,pattern in MATCHES.items() if re.search(pattern,question)]
    if not applicable:
        return 'clarify'
    if "automation" in applicable:
        return "automation"
    # A specific program may involve a generic tool, language or project file.
    precise=[x for x in applicable if x not in ("documents","development","python")]
    if len(precise)>1:
        return 'clarify'
    return applicable[0]


class Encoder:
    def __init__(self,folder):
        root=Path(folder)
        for file,checksum in CHECKSUMS.items():
            assert hashlib.sha256((root/file).read_bytes()).hexdigest()==checksum
        config=ort.SessionOptions()
        config.intra_op_num_threads=2
        config.inter_op_num_threads=1
        self.runtime=ort.InferenceSession(str(root/'encoder.onnx'),sess_options=config,providers=['CPUExecutionProvider'])
        self.tokenizer=Tokenizer.from_file(str(root/'tokens.json'))
        self.tokenizer.enable_truncation(160)
        self.tokenizer.no_padding()

    def encode(self,text):
        encoded=self.tokenizer.encode('query: '+text)
        args={name:np.asarray([values],np.int64) for name,values in (
          ("input_ids",encoded.ids),("token_type_ids",encoded.type_ids),("attention_mask",encoded.attention_mask))}
        vector=self.runtime.run(None,args)[0][0].mean(axis=0)
        return vector/np.linalg.norm(vector)


def trial(cases,encoder):
    examples=[(key,title) for key in LABELS for title in [DESCRIPTIONS[key],*LABELS[key]]]
    vectors=np.stack([encoder.encode(title) for _,title in examples])
    rows=[]
    for n,(kind,texts) in enumerate(cases.items()):
        for i,text in enumerate(texts):
            start=perf_counter()
            choice=explicit(text)
            rule_us=round(1e6*(perf_counter()-start))
            start=perf_counter()
            sim=vectors@encoder.encode(text)
            scores=sorted(((float(max(sim[k*3:k*3+3])),key) for k,key in enumerate(LABELS)),reverse=True)
            took=round(1000*(perf_counter()-start),2)
            score=scores[0][0]
            gap=score-scores[1][0]
            predicted=scores[0][1]
            # Two independent votes. A disagreement always asks the user.
            conservative=choice if choice==predicted else 'clarify'
            rows.append(dict(case=f'w{n+1}-{i+1}',expected=kind,rule=choice,index=predicted,
                        consensus=conservative,ruleUs=rule_us,indexMs=took,score=round(score,4),margin=round(gap,4)))
    results={}
    for field in ("rule","index","consensus"):
        positives=[x for x in rows if x['expected']!='clarify']
        unclear=[x for x in rows if x['expected']=='clarify']
        results[field]=dict(correct=sum(r[field]==r["expected"] for r in positives),
           wrong=sum(r[field]!=r["expected"] and r[field]!='clarify' for r in positives),
           abstained=sum(r[field]=='clarify' for r in positives),
           negativesDeclined=sum(r[field]=='clarify' for r in unclear))
    return dict(positive=len(positives),negative=len(unclear),summary=results,ruleMedianUs=median(r['ruleUs'] for r in rows),
                indexMedianMs=median(r['indexMs'] for r in rows),rows=rows)


if __name__=='__main__':
    args=argparse.ArgumentParser()
    args.add_argument('--folder',required=True)
    args.add_argument('--holdout',action='store_true')
    o=args.parse_args()
    start=perf_counter()
    encoder=Encoder(o.folder)
    setup=round(1000*(perf_counter()-start),2)
    if o.holdout:
        from workload_holdout import HOLDOUT
        cases=HOLDOUT
    else:
        cases=CASES
    print(json.dumps(dict(offline=True,synthetic=True,noCredentials=True,selectionOnly=True,
          setupWithDigestMs=setup,dataset='holdout' if o.holdout else 'comparison',
          **trial(cases,encoder)),indent=2))
