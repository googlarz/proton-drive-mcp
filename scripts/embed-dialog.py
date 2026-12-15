import re,json
def embed(src_path, const, strip_shot):
    raw=open(src_path).read()
    raw=re.sub(r'  // RENDER-START.*?// RENDER-END\n','',raw,flags=re.S)
    if strip_shot: raw=raw.replace(strip_shot,'')
    arr='export const %s = [\n'%const+''.join('  '+json.dumps(l)+',\n' for l in raw.rstrip('\n').split('\n'))+'].join("\\n");\n'
    p='src/utils/macDialog.ts'; s=open(p).read()
    pat=r'export const %s = \[.*?\]\.join\("\\n"\);\n'%const
    if re.search(pat,s,flags=re.S): s=re.sub(pat,lambda m:arr,s,flags=re.S)
    else: s=s.replace('/** "error" means',arr+'\n/** "error" means',1)
    open(p,'w').write(s)
embed('scripts/rich-dialog.jxa.js','RICH_DIALOG_SCRIPT',", shotPath = argv[5] || ''")
embed('scripts/link-result.jxa.js','LINK_RESULT_SCRIPT',"")
