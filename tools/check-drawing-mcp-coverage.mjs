/** Verify successful protocol coverage against the catalog shipped in the tested UI bundle. */
import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
const root=process.argv[2];
if(!root)throw new Error('Usage: node tools/check-drawing-mcp-coverage.mjs <playwright-output-directory>');
const catalog=JSON.parse(readFileSync('static/browser/web-mcp-actions.json','utf8'));
const required=new Set();
for(const tool of catalog.actions.filter(tool=>tool.name.startsWith('viewer_drawing_'))){
    const props=tool.inputSchema.properties;
    const variants=props.action?.enum??props.direction?.enum;
    if(variants)for(const value of variants)required.add(tool.name+':'+value);else required.add(tool.name);
    if(tool.name==='viewer_drawing_tool')for(const value of props.mode.enum)required.add('mode:'+value);
    if(tool.name==='viewer_drawing_edit')for(const op of props.operations.items.oneOf??props.operations.items.anyOf)
        required.add('edit:'+op.properties.type.const);
}
const groups=new Map();
/** Attachments are isolated per test, so parallel workers never share a mutable coverage file. */
function visit(path){for(const entry of readdirSync(path,{withFileTypes:true})){
    const file=join(path,entry.name);
    if(entry.isDirectory())visit(file);
    else if(entry.name.startsWith('drawing-mcp-operations')){
        const report=JSON.parse(readFileSync(file,'utf8'));
        if(report.status!=='passed')continue;
        const key=report.browser+'/'+report.transport,set=groups.get(key)??new Set();
        for(const op of report.operations)set.add(op);groups.set(key,set);
    }
}}
visit(root);
let failed=false;
for(const browser of ['chromium','firefox'])for(const adapter of ['remote','document']){
    const key=browser+'/'+adapter,covered=groups.get(key)??new Set(),missing=[...required].filter(op=>!covered.has(op));
    console.log(`${key}: ${required.size-missing.length}/${required.size} drawing tools/variants`);
    if(missing.length){console.error('Missing: '+missing.join(', '));failed=true;}
}
if(failed)process.exitCode=1;
