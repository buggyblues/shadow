# Keep personal settings intact.
if [ -f "$HOME/.bashrc" ]; then
    . "$HOME/.bashrc"
else
    PS1='\[\e[1;38;5;222m\]ninoid\[\e[0m\]  \w  $ '
fi
