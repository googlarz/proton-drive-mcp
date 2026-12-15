import re,json
raw=open('scripts/rich-dialog.jxa.js').read()
raw=re.sub(r'  // RENDER-START.*?// RENDER-END\n','',raw,flags=re.S).replace(", shotPath = argv[4] || ''",'')
src=raw.rstrip('\n').split('\n')
arr='export const RICH_DIALOG_SCRIPT = [\n'+''.join('  '+json.dumps(l)+',\n' for l in src)+'].join("\\n");\n'
p='src/utils/macDialog.ts'; s=open(p).read()
s=re.sub(r'export const RICH_DIALOG_SCRIPT = \[.*?\]\.join\("\\n"\);\n',lambda m:arr,s,flags=re.S)
open(p,'w').write(s)
