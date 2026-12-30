export const hudStyles = `
.journey-hud,.journey-modal {
 box-sizing:border-box;color:var(--po-hi,#eceff4);background:color-mix(in srgb,var(--po-panel,#2b313d) 92%,transparent);backdrop-filter:blur(20px);
 border:1px solid var(--po-border,#434c5e);box-shadow:0 12px 32px rgba(10,12,18,.32);
 border-radius:20px;font:14px/1.5 'IBM Plex Sans',system-ui,sans-serif;padding:12px
}
.journey-hud{position:absolute;display:flex;flex-direction:column;gap:8px;z-index:3;overflow:auto}
.journey-hud header,.journey-hud form{display:flex;align-items:center;gap:4px}
.journey-hud strong{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding-left:6px;color:var(--po-hi,#eceff4);font-weight:600;letter-spacing:-0.01em}
@media(max-width:480px){
 .journey-hud header{flex-wrap:wrap;justify-content:space-between}
 .journey-hud strong{flex-basis:100%}
}
.journey-hud form{background:var(--po-deep,#232831);border:1px solid var(--po-border,#434c5e);border-radius:999px;padding:3px}
.journey-hud[data-expanded=false]{background:color-mix(in srgb,var(--po-panel,#2b313d) 88%,transparent);border-color:var(--po-border,#434c5e);box-shadow:0 10px 28px rgba(10,12,18,.28);backdrop-filter:blur(20px)}
.journey-hud[data-expanded=false] button{background-color:color-mix(in srgb,var(--po-hi,#eceff4) 7%,transparent)}
.journey-hud form{backdrop-filter:blur(16px)}
.journey-hud:focus-visible{outline:2px solid var(--po-selected,#4b6432);outline-offset:-2px}
.journey-hud strong{white-space:normal;overflow-wrap:anywhere}
.journey-hud button[aria-label=Stop]{background-color:var(--po-red,#b0252f)!important;color:#fff}
@media(min-width:850px){.journey-hud{font-size:14px}.journey-hud header{flex-wrap:wrap}.journey-hud strong{flex-basis:100%}}
.journey-hud input{width:0;flex:1;background:none;color:inherit;font-size:14px;border:0;outline:none;padding-inline:8px}
.journey-hud input::placeholder{color:var(--po-dim,#9aa4b8)}
.journey-lines{flex:1 1 auto;overflow:auto;overflow-wrap:anywhere;padding:4px 6px;display:flex;flex-direction:column;gap:6px;line-height:1.45}
.journey-lines b{margin-right:6px;color:var(--po-hi,#eceff4);font-weight:600}
.journey-lines [data-speaker=Mira]{color:var(--po-magenta,#eaa891)}
.journey-lines [data-speaker=You]{color:var(--po-blue,#88b0cb)}
.journey-lines [data-speaker=Tuck]{color:var(--po-green,#a6c084)}
:is(.journey-hud,.journey-modal) button{min-height:36px;min-width:36px;border-radius:999px;background:color-mix(in srgb,var(--po-hi,#eceff4) 6%,transparent);color:inherit;padding:0 12px;border:1px solid var(--po-border-soft,#353c4a);cursor:pointer;transition:background 140ms ease,border-color 140ms ease}
:is(.journey-hud,.journey-modal) button:hover{background-color:color-mix(in srgb,var(--po-hi,#eceff4) 12%,transparent);border-color:var(--po-border,#434c5e)}
:is(.journey-hud,.journey-modal) button:active{background-color:color-mix(in srgb,var(--po-hi,#eceff4) 18%,transparent)}
:is(.journey-hud,.journey-modal) button:disabled{opacity:.45;cursor:default}
:is(.journey-hud,.journey-modal) :focus-visible{outline:2px solid var(--po-selected,#4b6432);outline-offset:-2px}
.journey-modal{margin:auto;width:min(390px,95vw);max-height:90dvh;padding:18px}
.journey-modal::backdrop{background:rgba(12,15,20,.48);backdrop-filter:blur(4px)}
.journey-modal h2{font-size:16px;font-weight:600;margin-top:10px}
.journey-modal p{margin:6px 0 14px;color:var(--po-dim,#9aa4b8)}
.journey-groups{display:grid;gap:6px;overflow:auto;max-height:48dvh}
.journey-modal[aria-label=Actions]{position:absolute;inset:auto;z-index:19;margin:0;overflow:visible;background:none;backdrop-filter:none;box-shadow:none;border:none;padding:0;width:max-content}
.journey-wheel{width:min(310px,94vw,max(230px,100dvh - 300px));aspect-ratio:1;position:relative}
.journey-wheel button{position:absolute;display:flex;flex-direction:column;gap:3px;align-items:center;justify-content:center;width:35%;height:35%;background:color-mix(in srgb,var(--po-panel,#2b313d) 94%,transparent);border:1px solid var(--po-border,#434c5e);backdrop-filter:blur(16px)}
.journey-wheel button:first-child{top:1%;left:32.5%;background:var(--po-selected,#4b6432);color:var(--po-on-selected,#faf4ec);border-radius:50% 50% 36% 36% / 30% 30% 70% 70%}
.journey-wheel button:nth-child(2){left:1%;top:32.5%;border-radius:30% 70% 70% 30% / 50% 36% 36% 50%}
.journey-wheel button:nth-child(3){right:1%;top:32.5%;border-radius:70% 30% 30% 70% / 36% 50% 50% 36%}
.journey-wheel button:nth-child(4){bottom:1%;left:32.5%;border-radius:36% 36% 50% 50% / 70% 70% 30% 30%}
.journey-wheel button:last-child{inset:39%;width:22%;height:22%;border-radius:50%}
.journey-wheel button:hover{filter:brightness(1.1)}
`;
