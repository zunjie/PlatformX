# -*- coding: utf-8 -*-
"""
对齐 PlatformX data.js 的专家/技能/连接器到真实 WorkBuddy 生态。

策略（真实 + 演示混合）：
1. 已存在的真实条目 -> 加 "official": true（幂等，不会重复加）
2. 缺失的真实官方技能/连接器 -> 追加到对应数组末尾
3. 连接器：修正真实连接器（GitHub/Notion/腾讯文档等）的 status 语义，补 official 标记

字段结构完全沿用 data.js 现有格式，不破坏渲染。
可重复运行（幂等）。
"""
import json
import re
import sys
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
DATA = BASE / "js" / "data.js"
src = DATA.read_text(encoding="utf-8")


def extract_array(name):
    m = re.search(r"const %s = \[([\s\S]*?)\n\];" % name, src)
    if not m:
        raise SystemExit(f"未找到数组 {name}")
    return m


# ---------------- 真实清单（本机权威 + 系统注入） ----------------

# 真实官方技能：name -> (label, cat, desc)
# 描述取自 WorkBuddy 官方技能目录原文
REAL_SKILLS = {
    # 文档类（办公）
    "docx": ("Word 文档", "办公", "创建、读取、编辑、格式化与美化 Microsoft Word .docx 文档。"),
    "xlsx": ("Excel 表格", "办公", "全生命周期 Excel：建表、公式、图表、透视与格式化。"),
    "pdf": ("PDF 处理", "办公", "提取文本表格、创建、合并拆分、加水印加密、OCR 与表单。"),
    "pdfkit-py": ("PDF 编辑", "办公", "对已有 PDF 进行读取、提取、编辑、合并、拆分、转换、水印、加密。"),
    "kdocs": ("金山文档", "办公", "操作 WPS 云文档（kdocs.cn），知识存入、文档转 Markdown、表格美化。"),
    "wecom-unified": ("企业微信", "办公", "企业微信全套：通讯录、文档、表格、日程、会议、待办、微盘、邮件、消息。"),
    "workbuddy-docx": ("专业 Word", "办公", "专业 Word 创作与美化：研报、论文、公文、合同、提案。"),
    "workbuddy-pptx": ("演示文稿", "办公", "创建、理解与编辑专业 PowerPoint，按主题或文档一键成稿。"),
    "workbuddy-sheetagent": ("表格智能体", "办公", "表格任务统一入口：读取、查询、编辑、分析、清洗、透视、公式、图表。"),
    "workbuddy-xmind": ("思维导图", "办公", "创建、理解与编辑思维导图（.xmind），增删节点、调结构、改样式。"),
    "workbuddy-pdf": ("PDF 阅读", "办公", "读取、总结、搜索与理解 PDF，提取文本/表格/图片。"),
    # 开发类
    "cloud-service": ("云服务", "开发", "网站/小程序托管后端：云数据库、文件存储、用户认证、免密钥大模型调用。"),
    "library": ("资料库", "开发", "创建、编辑、组织、搜索、分享云上文档/表格/HTML/链接/网盘文件。"),
    "mini-program-development": ("小程序开发", "开发", "创建、修改、预览与托管发布微信小程序。"),
    "workbuddy-html": ("数据看板", "开发", "关联表格/外部数据源的 HTML 工作台、看板、收集表、跟踪器。"),
    "workbuddy-finance-skill": ("金融技能", "开发", "金融/投资/股票/基金/量化/选股/期权等金融场景总入口。"),
    "sites": ("站点发布", "开发", "把本地项目部署、发布为在线链接，或下线分享链接。"),
    "expert-manager": ("专家管理", "开发", "专家包全生命周期：转化、修改、合规检查、批量更新、质量审查。"),
    "skill-creator": ("技能创建", "开发", "创建/更新扩展 WorkBuddy 能力的技能（Skill）。"),
    "plugin-creator": ("插件创建", "开发", "创建和维护插件：技能、连接器（MCP）与 CLI 的组合能力包。"),
    # 多模态
    "buddy-image-processing": ("图像处理", "设计", "去文字水印、通用增强、人像美化、图像修复、通用抠图。"),
    "buddy-multimodal-generation": ("多模态生成", "设计", "生成 3D 模型或模板化图生视频效果。"),
    "image-gen": ("图像生成", "设计", "文本生图与图生图，支持多种图像模型。"),
    "video-gen": ("视频生成", "设计", "文本生视频、首末帧或参考媒体生成短视频。"),
    # 合规与市场
    "geo-map-compliance-guard": ("地图合规", "开发", "地图生成/可视化/路径/位置服务强制合规，严守中国地图数据规范。"),
    "marketplace-skill-installer": ("技能安装", "开发", "一句话搜索并安装 Skill 到 WorkBuddy。"),
    "recommend-experts": ("专家推荐", "开发", "按任务推荐专家角色或多角色协作。"),
    "recommend-plugins": ("插件推荐", "开发", "为任务推荐外部应用/服务/API/MCP 的连接器与插件。"),
    "local-office-edit": ("本地办公编辑", "办公", "实时读写本机 Office/WPS 文件，所见即所得编辑。"),
    "office-routing": ("办公路由", "办公", "本地 pdf/doc/ppt/xmind 等办公任务路由入口。"),
    "humanizer": ("文本润色", "办公", "把 AI 文本改写得更自然、像人写。"),
    "self-improving-agent": ("自改进智能体", "开发", "自我改进与迭代的智能体能力。"),
}

# 真实连接器：name -> (cat, auth, desc)
REAL_CONNECTORS = {
    "GitHub": ("开发", "OAuth", "代码仓库、Issue、PR、CI、代码搜索与协作。"),
    "金山文档": ("文档", "OAuth", "WPS 云文档：文档、表格、智能表格、知识库与分享。"),
    "Notion": ("文档", "OAuth", "笔记、知识库与数据库一体化工作区。"),
    "腾讯文档": ("文档", "OAuth", "腾讯文档个人版（docs.qq.com）在线文档与表格。"),
    "腾讯会议": ("协作", "OAuth", "会议管理、录制、纪要与参会报告。"),
    "企业微信": ("协作", "OAuth", "消息、文档、日程、会议、待办、微盘与邮件。"),
}

# 真实专家市场：现有条目 name 中的关键词 -> official 标记
# 真实专家市场（本机 plugins/cache/experts）仅 4 个：
#   biz-invest-expert -> 投资顾问
#   contract-legal-expert -> 法务顾问/公司法务/合同与法务助理
#   senior-developer -> 全栈工程师（高级开发）
#   workspace-builder -> （无直接对应，跳过）
# 用精确的完整名称匹配，避免把"微服务架构师"等误标为真实专家
REAL_EXPERT_NAMES = {"投资顾问", "法务顾问", "公司法务", "合同与法务助理", "全栈工程师"}

# 额外真实连接器（智能体邮箱）
AGENT_MAIL = ("智能体邮箱", "协作", "OAuth", "Agent Mail 智能体邮箱：收发邮件、管理附件与对话。")

# ---------------- 处理函数 ----------------

def add_official_to_existing(seg_name, real_names):
    """给已存在条目加 official: true（幂等）。"""
    global src
    seg = extract_array(seg_name)
    start = seg.start()
    seg_text = seg.group(0)

    def repl(m):
        name = m.group(2)
        if name in real_names and '"official"' not in m.group(0):
            # 在对象末尾的 } 前插入 "official": true 行
            body = m.group(0)
            # body 形如 "  {\n ...\n  }"，去掉最后的 "\n  }" 再补
            idx = body.rfind("\n  }")
            return body[:idx] + ',\n    "official": true' + body[idx:]
        return m.group(0)

    # 匹配完整对象：从 "  {" 到行首 "  }"（含）。非贪婪。
    pattern = re.compile(
        r'(  \{\s*\n\s*"id":\s*"[^"]+",\s*\n\s*"name":\s*"([^"]+)"[\s\S]*?\n  \})'
    )
    new_seg = pattern.sub(repl, seg_text)
    src = src[:start] + new_seg + src[start + len(seg_text):]


def add_missing_skills():
    """追加缺失的真实官方技能到 SKILLS 数组。"""
    global src
    seg = extract_array("SKILLS")
    seg_text = seg.group(0)
    # 现有 name 集合
    existing = set(re.findall(r'"name":\s*"([^"]+)"', seg_text))
    # 现有最大 id 编号
    ids = [int(x) for x in re.findall(r'"id":\s*"s(\d+)"', seg_text)]
    next_id = max(ids) + 1

    additions = []
    for name, (label, cat, desc) in REAL_SKILLS.items():
        if name in existing:
            continue
        additions.append(
            '  {\n'
            f'    "id": "s{next_id}",\n'
            f'    "name": "{name}",\n'
            f'    "label": "{label}",\n'
            f'    "cat": "{cat}",\n'
            f'    "desc": "{desc}",\n'
            '    "tools": ["use"],\n'
            '    "runs": 0,\n'
            '    "installed": false,\n'
            '    "official": true\n'
            '  }'
        )
        next_id += 1

    if not additions:
        return 0

    # 在数组末尾 ]; 前插入
    seg_text = seg_text.rstrip()
    assert seg_text.endswith("];"), "SKILLS 数组结尾异常: %r" % seg_text[-6:]
    inner = seg_text[:-2].rstrip()
    new_inner = inner + ",\n\n" + ",\n".join(additions) + "\n"
    new_seg = new_inner + "\n];"
    src = src[:seg.start()] + new_seg + src[seg.start() + len(seg_text):]
    return len(additions)


def add_official_experts():
    """给专家中命中真实市场关键词的条目加 official。"""
    global src
    seg = extract_array("EXPERTS")
    start = seg.start()
    seg_text = seg.group(0)

    def repl(m):
        name = m.group(2)
        if name in REAL_EXPERT_NAMES and '"official"' not in m.group(0):
            body = m.group(0)
            idx = body.rfind("\n  }")
            return body[:idx] + ',\n    "official": true' + body[idx:]
        return m.group(0)

    pattern = re.compile(
        r'(  \{\s*\n\s*"id":\s*"[^"]+",\s*\n\s*"name":\s*"([^"]+)"[\s\S]*?\n  \})'
    )
    new_seg = pattern.sub(repl, seg_text)
    src = src[:start] + new_seg + src[start + len(seg_text):]


def add_missing_connectors():
    """追加/标记真实连接器。"""
    global src
    seg = extract_array("CONNECTORS")
    seg_text = seg.group(0)
    existing = set(re.findall(r'"name":\s*"([^"]+)"', seg_text))
    ids = [int(x) for x in re.findall(r'"id":\s*"c(\d+)"', seg_text)]
    next_id = max(ids) + 1

    additions = []
    all_connectors = list(REAL_CONNECTORS.items()) + [(AGENT_MAIL[0], AGENT_MAIL[1:])]
    for name, (cat, auth, desc) in all_connectors:
        if name in existing:
            continue
        additions.append(
            '  {\n'
            f'    "id": "c{next_id}",\n'
            f'    "name": "{name}",\n'
            f'    "cat": "{cat}",\n'
            f'    "desc": "{desc}",\n'
            f'    "auth": "{auth}",\n'
            '    "status": "disconnected",\n'
            '    "official": true\n'
            '  }'
        )
        next_id += 1

    if not additions:
        return 0

    seg_text = seg_text.rstrip()
    assert seg_text.endswith("];"), "CONNECTORS 数组结尾异常"
    inner = seg_text[:-2].rstrip()
    new_seg = inner + ",\n\n" + ",\n".join(additions) + "\n];"
    src = src[:seg.start()] + new_seg + src[seg.start() + len(seg_text):]
    return len(additions)


def main():
    # 1. 技能：给已存在的真实技能加 official
    add_official_to_existing("SKILLS", set(REAL_SKILLS.keys()))
    # 2. 连接器：给已存在的真实连接器加 official
    add_official_to_existing("CONNECTORS", set(REAL_CONNECTORS.keys()))
    # 3. 专家：给命中真实市场关键词的条目加 official
    add_official_experts()
    # 4. 追加缺失技能
    n_sk = add_missing_skills()
    # 5. 追加缺失连接器
    n_co = add_missing_connectors()

    DATA.write_text(src, encoding="utf-8")
    print(f"追加技能: {n_sk} 条")
    print(f"追加连接器: {n_co} 条")
    print(f"已写入 {DATA}")


if __name__ == "__main__":
    main()
