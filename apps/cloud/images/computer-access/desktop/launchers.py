"""Render the Dock and Appfinder from the same list of guest apps."""
import os
import resource
import runpy
from pathlib import Path

ASSETS = Path(__file__).resolve().parent
# Keep the wastebasket after the Dock divider.
APPS = (
    ('folder', '工作文件', 'Work files', 'folder', '浏览云电脑工作目录'),
    ('browser', '浏览器', 'Web browser', 'search', '在 Chromium 中打开工作目录'),
    ('edit', '文本编辑', 'Text editor', 'edit', '打开或编辑文稿'),
    ('term', '终端', 'Terminal', 'term', '在工作目录中运行命令'),
    ('trash', '回收站', 'Trash', 'bin', '查看已移至回收站的文件'),
)


def browser_available():
    if not os.access('/usr/local/bin/browser', os.X_OK):
        return False
    # Load only the bundled launcher under python -I, never modules from /work.
    return runpy.run_path(str(ASSETS.parent / 'browser.py'))['has_task_budget']()


def configure(runtime, browser):
    directory = runtime / 'applications'
    directory.mkdir(mode=0o700, exist_ok=True)
    # Both variants fill the same 425px Openbox dock. Share the missing
    # browser's space between the remaining buttons and the two outer edges.
    panel_padding, button_padding = (9, 5) if browser else (12, 11)
    buttons = []

    def button(label, icon, command):
        buttons.append(f"""button = new
button_icon = {ASSETS}/{icon}.png
button_max_icon_size = 52
button_padding = {button_padding} 0 0
button_background_id = 2
button_lclick_command = {command}
button_tooltip = {label}
""")

    button('应用', 'nino', f'{ASSETS}/activate apps')
    for key, label, english, icon, comment in APPS:
        if key == 'browser' and not browser:
            continue
        command = f'{ASSETS}/activate {key}'
        button(label, icon, command)
        (directory / f'ninoid-{key}.desktop').write_text(f"""[Desktop Entry]
Type=Application
Name={english}
Name[zh_CN]={label}
Comment[zh_CN]={comment}
Icon={ASSETS}/{icon}.png
Exec={command}
Terminal=false
Categories=Utility;
""")

    items = 'P' * (len(buttons) - 1) + ':P'
    (runtime / 'tint2rc').write_text(
        f'panel_items = {items}\npanel_padding = {panel_padding} 7 4\n'
        + (ASSETS / 'tint2rc').read_text() + ''.join(buttons))


def start_dock(runtime):
    # tint2 closes every fd below the soft limit on each click. A container can
    # have over a million. Keep its hard limit and restore the soft one in activate.
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    if soft == resource.RLIM_INFINITY or soft > 4096:
        os.environ['NINOID_DOCK_NOFILE'] = 'unlimited' if soft == resource.RLIM_INFINITY else str(soft)
        resource.setrlimit(resource.RLIMIT_NOFILE, (4096, hard))
    os.execvp('tint2', ['tint2', '-c', str(runtime / 'tint2rc')])


if __name__ == '__main__':
    runtime = Path(os.environ['XDG_RUNTIME_DIR'])
    configure(runtime, browser_available())
    start_dock(runtime)
