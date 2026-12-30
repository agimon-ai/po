/** Code-mode types of `TeamRow`. The namespace that uses them declares `ObjectiveKey` itself. */
export const TEAM_DECLARATIONS = `interface TeamNumber {key:ObjectiveKey;revision:number;measure:string;unit:string;startValue:number;target:number;period:{start:number;end:number};value?:number;state:'known'|'unknown'|'unavailable';met:boolean;movement:'rising'|'flat'|'falling'|'unknown';unproven:number}
interface TeamBlocker {id:string;revision:number;action:string;impact?:string;decision:string;objective?:ObjectiveKey&{revision:number};createdAt:number;waitingFor:'owner'|'position'|'nobody'}
interface TeamRow {positionId:string;title:string;vacant:boolean;health:'blocked'|'falling'|'unknown'|'steady';objectives:TeamNumber[];openBlockers?:number;blockers:TeamBlocker[]}`;
