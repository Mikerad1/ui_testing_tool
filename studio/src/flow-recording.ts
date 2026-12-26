import { ChangeDetectionStrategy, Component, EventEmitter, Input, OnChanges, OnDestroy, OnInit, Output, SimpleChanges, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Button } from '@ui-sdk/angular/button';
import { mergeDraftChanges, readKnowledgeRecords } from './knowledge-model';
import { StudioDraftApi, type StudioDraftSnapshot } from './draft-validation';
import { dumpWorkflow, readWorkflowFiles, type WorkflowDoc } from './flow-model';
export type WorkflowLocatorScope = { by: 'role'; role: string; name: string } | { by: 'test_id'|'id'|'heading_parent'|'disclosure_parent'; value: string } | { by: 'branch_scope'; anchor: 'heading'|'disclosure'|'text'; value: string; path: string[] };
export type WorkflowLocatorFrame = { route: string; name?: string };
export type WorkflowLocatorTarget =
  | { by: 'role'; role: string; name?: string; direct_path?: string[]; scope?: WorkflowLocatorScope[]; frame?: WorkflowLocatorFrame }
  | { by: 'label' | 'placeholder' | 'test_id' | 'text' | 'css'; value: string; direct_path?: string[]; scope?: WorkflowLocatorScope[]; frame?: WorkflowLocatorFrame };
export type WorkflowLocatorCandidate = { description: string; target: WorkflowLocatorTarget; verified: true };
type RecordingAction = { kind: 'click'|'fill_placeholder'|'select'|'press'|'navigate'; target?: WorkflowLocatorTarget; candidates?: WorkflowLocatorCandidate[]; label?:string; choice?:string; choice_value?:string; key?:string; route?:string; ambiguous?:boolean; at?:number };
type RecordingSession = { browser_session_id:string; label:string; operator_owned?:boolean };
type RecordingView = { project_id:string|null; supported:boolean; headless:boolean; recording_browser_available?:boolean; browser_remembered?:boolean; browser_persistence_fallback?:boolean; browser_session_notice?:string; browser_sessions:RecordingSession[]; recovery_browser_session_id?:string; status:'idle'|'active'|'paused'|'ended'; flow_id?:string; flow_name?:string; start_screen?:string; start_route?:string; steps:RecordingAction[]; overflow:boolean; locator_pick?:{request_id:string;preview_id?:string;step_id:string;status:'active'|'selected'|'cancelled'|'stale';label?:string;candidates?:WorkflowLocatorCandidate[];notice?:string}; notice?:string };

type ReviewStep = { id:string; action:string; label:string; notes?:string; target?:any; targetVerified?:boolean; candidates?:WorkflowLocatorCandidate[]; value?:string; key?:string; condition?:string; ambiguous:boolean; source:RecordingAction; useFixture?:boolean; fixture?:string; verification?:boolean };
export type BranchSuffixRequest={requestId:string;parentWorkflowId:string;choiceStepId:string;branchId:string;branchLabel:string;browserSessionId:string};
function locatorReviewJson(value:unknown):string{if(Array.isArray(value))return`[${value.map(locatorReviewJson).join(',')}]`;if(value&&typeof value==='object')return`{${Object.keys(value as Record<string,unknown>).sort().map(key=>`${JSON.stringify(key)}:${locatorReviewJson((value as Record<string,unknown>)[key])}`).join(',')}}`;return JSON.stringify(value)??'undefined';}
function sameVerifiedCandidates(left:WorkflowLocatorCandidate[],right:WorkflowLocatorCandidate[]):boolean{return left.length===right.length&&left.every((candidate,index)=>candidate.verified===true&&right[index]?.verified===true&&candidate.description===right[index]?.description&&locatorReviewJson(candidate.target)===locatorReviewJson(right[index]?.target));}

@Component({
  selector:'umb-flow-recording', standalone:true, imports:[CommonModule,Button], changeDetection:ChangeDetectionStrategy.OnPush,
  styleUrl: "./flow-recording.css",
  template:`
    <section class="recorder" aria-labelledby="flow-recorder-title">
      <header class="recorder-head"><div><h3 id="flow-recorder-title">Record a browser flow</h3><p>Open a dedicated browser and demonstrate the flow yourself. No agent test is needed; UMB records only your actions on the selected tab.</p></div><div class="recorder-head-actions"><button uiButton type="button" class="quiet-button" (click)="testSavedDraft()" [disabled]="!canTestSavedDraft()">Test saved draft</button>@if(incompleteDraft()){<button uiButton type="button" (click)="resumeSavedReview()" [disabled]="busy()||disabled||!selectedTabAvailable()||view()?.status==='active'||view()?.status==='paused'">Resume incomplete recording</button>}<span class="status" [class.live]="view()?.status==='active'">{{statusLabel()}}</span></div></header>

      @if(branchCapture(); as branch){<p class="branch-capture-note" role="status"><b>Branch suffix mode · {{branch.branchLabel}}</b><span>Start only on the selected active tab after you manually restore this branch’s validated checkpoint. The synthetic start-route is omitted, so the suffix cannot replay the shared prefix or reset the choice. Studio never restores state or runs a path for you.</span></p>}
      @if(view()&&!view()?.supported){<p class="hint">Guided recording requires Chromium. Set <code>browser.engine: chromium</code> in Project settings and restart UMB.</p>}
      @if(view()?.browser_session_notice){<p class="hint" role="status">{{view()?.browser_session_notice}}</p>}
      @if(view()?.notice){<p class="notice" role="status">{{view()?.notice}}</p>}
      @if(error()){<p class="error" role="alert">{{error()}}</p>}
      @if(success()){<p class="success" role="status">{{success()}}</p>}
      @if (!view() && !error()) { <p class="notice" role="status">Checking the recording browser…</p> }
      @if(view()?.status==='idle'||view()?.status==='ended'){
        <div class="capture-grid">
        <div class="capture-column">
        <section class="capture-setup" aria-labelledby="capture-setup-title">
          <h4 id="capture-setup-title">Capture setup</h4>
          <p class="capture-help">A manual, operator-led browser session.</p>
        @if(!branchCapture()){
        <div class="browser-launch">
          <div><b>Dedicated Studio project browser</b><span>Sign in here as you normally would. Agent MCP sessions stay separate.</span></div>
          @if(view()?.recording_browser_available){
            <button uiButton type="button" (click)="browserSession('close')" [disabled]="busy()">Close recording browser</button>
          }@else{
            <button uiButton class="primary" type="button" (click)="browserSession('start')" [disabled]="disabled||busy()||!view()?.supported">Open recording browser</button>
          }
        </div>
        <div class="browser-launch session-preference">
          <div><b>{{view()?.browser_remembered?'Remembering is on for this project':'Keep this project signed in on this computer'}}</b><span>Sign in normally in the Studio browser. Only site sessions the site permits to persist can survive a restart; temporary server sessions and session-only cookies may be lost when Chromium closes. Studio does not extend expiry or use your regular browser profile or saved account. No password is stored or filled, and other projects and agent sessions cannot use this profile.</span></div>
          @if(view()?.browser_remembered){
            <button uiButton class="danger" type="button" (click)="browserSession('forget')" [disabled]="busy()">Forget saved session</button>
          }@else{
            <button uiButton type="button" (click)="browserSession('remember')" [disabled]="disabled||busy()||!view()?.supported">Remember this project session</button>
          }
        </div>
        }
        <div class="start-form">
          <label>Flow name<input #flowNameInput type="text" [value]="flowName()" (input)="flowName.set(value($event))" placeholder="e.g. Create a credit invoice" [disabled]="disabled||busy()"></label>
          <label>Browser session<select aria-label="Recording browser tab" (change)="sessionId.set(value($event))" [disabled]="disabled||busy()||!!branchCapture()"><option value="" [selected]="!sessionId()">Choose an eligible active tab</option>@for(item of view()?.browser_sessions??[];track item.browser_session_id){<option [value]="item.browser_session_id" [selected]="sessionId()===item.browser_session_id">{{item.label}}</option>}</select></label>
          <label>Starting screen ID <select [value]="startScreen()" (change)="startScreen.set(value($event))" [disabled]="disabled||busy()"><option value="">Not linked</option>@for(screen of screens();track screen){<option [value]="screen">{{screen}}</option>}</select></label>
          <div class="form-actions"><button uiButton class="primary" type="button" (click)="act('start',flowNameInput.value)" [disabled]="disabled||busy()||!selectedTabAvailable()||!flowName().trim()">Start recording</button><button uiButton type="button" (click)="refresh()" [disabled]="busy()">Refresh</button></div>
        </div>
        </section>
      <div class="privacy"><b>Privacy boundary</b><span>Typed text and field values are never recorded. Text fields become placeholders. Passwords, clipboard, contenteditable text, and agent/MCP actions are excluded.</span></div>
        </div>
        <div class="capture-column">
          <section class="tab-preview" aria-labelledby="selected-recording-tab">
            <div class="tab-chrome"><svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="4" width="16" height="12" rx="2"/><path d="M2 8h16m-12-2h1"/></svg><h4 id="selected-recording-tab">Selected browser tab</h4></div>
            @if (selectedTabLabel(); as tab) { <p class="tab-label">{{tab}}</p><span class="status live">Eligible tab</span> }
            @else { <p class="tab-label">No eligible tab selected</p> }
            <p class="capture-help">Use the browser window directly. Studio does not display the page or its input values here.</p>
          </section>
          <section class="capture-stages" aria-labelledby="recording-stages">
            <h4 id="recording-stages">After capture</h4>
            <ol><li><b>Demonstrate</b><span>Actions on the selected tab only.</span></li><li><b>Review</b><span>Edit labels, locators, and checks.</span></li><li><b>Save as flow draft</b><span>Saving does not run or publish steps.</span></li></ol>
          </section>
        </div>
        </div>
      }
      @if(view()?.status==='active'||view()?.status==='paused'){
        <div class="recording-bar"><div><b>{{view()?.flow_name}}</b><span>Start route: <code>{{view()?.start_route}}</code>{{view()?.start_screen?' · '+view()?.start_screen:''}}</span></div><div class="actions">
          @if(view()?.status==='active'){<button uiButton type="button" (click)="act('pause')" [disabled]="busy()">Pause</button><button uiButton class="danger" type="button" (click)="act('stop')" [disabled]="busy()">Stop &amp; review</button>}
          @if(view()?.status==='paused'){<button uiButton class="primary" type="button" (click)="act('resume')" [disabled]="busy()||disabled">Resume</button><button uiButton class="danger" type="button" (click)="act('stop')" [disabled]="busy()">Stop &amp; review</button>}
          <button uiButton type="button" (click)="act('undo')" [disabled]="busy()||!(view()?.steps?.length)">Undo last</button>
        </div></div>
        @if(view()?.status==='active'){<p class="operator-note"><i></i> Recording operator gestures. Use the application normally; no automatic browser actions run.</p>}
      }
      @if(view()?.status==='ended' && discardedFlowId() !== view()?.flow_id){
        <div class="review-head"><div><b>Review {{steps().length}} step{{steps().length===1?'':'s'}}</b><span>{{view()?.overflow?'Capture reached the event limit; remove steps before continuing.':'Edit labels and locators, reorder, and add visibility checks.'}} @if(branchCapture()){The synthetic start route was omitted.} Saving creates a draft only.</span></div><button uiButton class="primary" type="button" (click)="saveDraft()" [disabled]="disabled||busy()||steps().length<(branchCapture()?1:2)||!view()?.flow_id">Save reviewed flow as draft</button></div>
        @if (discardReviewPending()) {
          <div class="discard-review" role="group" aria-label="Confirm discarding review">
            <p>Discard the current review? Nothing will be saved to a workflow.</p>
            <button uiButton class="danger" type="button" (click)="discardReview()" [disabled]="busy()">Discard review</button>
            <button uiButton type="button" (click)="discardReviewPending.set(false)">Keep review</button>
          </div>
        } @else {
          <button uiButton class="discard-trigger" type="button" (click)="discardReviewPending.set(true)" [disabled]="busy() || !view()?.flow_id">Discard reviewed steps</button>
        }
        <ol class="step-list">
          @for(step of steps();track step.id;let i=$index){
            <li class="step" [class.ambiguous]="step.ambiguous">
              <div class="step-top"><span class="ordinal">{{i+1}}</span><span class="kind">{{step.action}}</span>@if(step.ambiguous){<span class="review-flag">Review locator</span>}<div class="step-controls"><button type="button" (click)="move(i,-1)" [disabled]="busy()||i===0" [attr.aria-label]="'Move step '+(i+1)+' up'">↑</button><button type="button" (click)="move(i,1)" [disabled]="busy()||i===steps().length-1" [attr.aria-label]="'Move step '+(i+1)+' down'">↓</button><button type="button" class="remove" (click)="remove(i)" [disabled]="busy()" [attr.aria-label]="'Remove step '+(i+1)">×</button></div></div>
              <label>Step label<input [value]="step.label" (input)="edit(i,'label',value($event))" [disabled]="busy()"></label><label>Operator note · not a runtime instruction<textarea rows=2 [value]="step.notes??''" (input)="edit(i,'notes',value($event))" placeholder="Optional context for the team" [disabled]="busy()"></textarea></label>
              @if(step.action!=='wait'&&!step.verification){
                @if(step.candidates?.length){<section class="locator-options" aria-label="Verified locator suggestions"><div class="locator-options-head"><b>Verified locator suggestions</b><span>Ranked by stability and checked against the exact control you used.</span></div>@for(candidate of step.candidates;track $index;let ci=$index){<article class="locator-option" [class.selected]="isSelectedLocator(step,candidate)"><div class="locator-option-copy"><b>{{ci===0?'Recommended':('Alternative '+(ci+1))}}</b><span>{{candidate.description}}</span></div><div class="locator-option-actions"><button type="button" (click)="previewCandidate(candidate)" [disabled]="busy()||!selectedTabAvailable()">Preview highlight</button><button type="button" (click)="useCandidate(i,candidate)" [disabled]="busy()">{{isSelectedLocator(step,candidate)?'Selected':'Use this locator'}}</button></div></article>}</section>}
                @else if(step.action!=='navigate'&&(!step.target||step.ambiguous)){<p class="locator-empty" role="status">No unique locator was verified for this control. Save the incomplete draft and pick the intended control now or later. Testing and publishing remain blocked until it is verified.</p>}
              }
              @if(step.action!=='navigate'&&(!step.target||step.ambiguous)&&!step.candidates?.length){
                <section class="locator-recovery" aria-label="Recover this recorded step" [attr.data-preview-id]="locatorPickFor(step)?.preview_id??null">
                  <div><b>Pick the control in the dedicated browser</b><span>Studio will highlight what you hover. It will not click the application control or read field values. Press Escape in the browser to cancel.</span></div>
                  @if(locatorPickFor(step); as pick){
                    <p class="pick-status" role="status">{{pick.label?'Highlighted: '+pick.label:pick.notice}}</p>
                    @if(pick.candidates?.length){<p class="pick-help">Choose a verified way to find this same highlighted control. The recommended option is strongest; each alternative was checked against the same control.</p><div class="pick-options" aria-label="Verified options for the highlighted control">@for(candidate of pick.candidates;track $index;let ci=$index){<article class="pick-option"><div class="pick-option-copy"><b>{{ci===0?'Recommended':'Alternative '+(ci+1)}}</b><span>{{candidate.description}}</span></div><div class="locator-option-actions"><button type="button" (click)="previewLocatorPick(candidate)" [disabled]="busy()">Preview this option</button><button type="button" class="primary" (click)="acceptLocatorPick(candidate)" [disabled]="busy()">Use this option</button></div></article>}</div>}
                    @else{<p class="locator-empty" role="status">No verified options for this control. Try hovering its label or surrounding control. You can save this draft and resolve the step later.</p>}
                    @if(pick.notice){<small>{{pick.notice}}</small>}
                    <div class="locator-option-actions"><button type="button" (click)="cancelLocatorPick()" [disabled]="busy()">Cancel</button></div>
                  }@else{
                    <button type="button" class="primary" (click)="startLocatorPick(step)" [disabled]="!canStartLocatorPick(step)">Pick in browser</button>
                    @if(locatorPickNoticeFor(step)){<small role="status">{{locatorPickNoticeFor(step)}}</small>}
                  }
                </section>
              }
              @if(step.action!=='wait'){
                <div class="locator-line"><label>Find by<select [value]="step.target?.['by']??'role'" (change)="changeTarget(i,value($event))" [disabled]="busy()"><option value="role">Role</option><option value="label">Label</option><option value="placeholder">Placeholder</option><option value="test_id">Test ID</option><option value="text">Text</option><option value="css">CSS selector</option></select></label>
                  @if(step.target?.['by']==='role'){<label>Role<input [value]="step.target?.['role']??''" (input)="targetField(i,'role',value($event))" placeholder="button" [disabled]="busy()"></label><label>Name<input [value]="step.target?.['name']??''" (input)="targetField(i,'name',value($event))" placeholder="Save invoice" [disabled]="busy()"></label>}
                  @else{<label>Locator value<input [value]="step.target?.['value']??''" (input)="targetField(i,'value',value($event))" [disabled]="busy()"></label>}
                </div>
              }
              @if(step.action==='fill'){
                <div class="fixture"><label class="check"><input type="checkbox" [checked]="step.useFixture" (change)="toggleFixture(i,checked($event))" [disabled]="busy()">Use a fixture value I approve for this controlled test</label>@if(step.useFixture){<label>Fixture value, typed here<input type="text" [value]="step.fixture??''" (input)="edit(i,'fixture',value($event))" placeholder="Enter a non-secret test value" [disabled]="busy()"></label>}@else{<small>Replay will require the operator/agent to provide a flow input; no source-page value is retained.</small>}</div>
              }
              @if(step.action==='select'){<label>Option value to replay<input [value]="step.value??''" (input)="edit(i,'value',value($event))" [disabled]="busy()"></label><small class="privacy-note">Observed label: {{step.source.choice}}. Only safe stable option values are carried into replay; enter one manually if needed.</small>}
              @if(step.action==='press'){<label>Allowed key<select [value]="step.key??'Enter'" (change)="edit(i,'key',value($event))" [disabled]="busy()"><option>Enter</option><option>Tab</option><option>Escape</option><option>ArrowDown</option><option>ArrowUp</option><option>Home</option><option>End</option></select></label>}
              @if(step.action==='navigate'){<label>Observed route <input [value]="step.value??''" (input)="edit(i,'value',value($event))" [disabled]="busy()"></label><small class="privacy-note">Routes were generalized to avoid recording identifiers. Review this route before replay.</small>}
              @if(step.verification){<small class="verify-note">Verification: {{step.condition==='url'?'wait for this route':'assert target is visible'}}</small>}
              @if(step.target&&step.action!=='wait'&&!step.verification){<button type="button" class="verify-button" (click)="addVerification(i)" [disabled]="busy()">+ Add visibility check after this step</button>}
            </li>
          }
        </ol>
        <footer class="review-footer"><span>No step runs while recording. Review the draft and validations before separately publishing or replaying it in a controlled fixture.</span><button uiButton class="primary" type="button" (click)="saveDraft()" [disabled]="disabled||busy()||steps().length<(branchCapture()?1:2)||!view()?.flow_id">Save reviewed flow as draft</button></footer>
      }
      @if(!view()?.browser_sessions?.length&&(view()?.status==='idle'||view()?.status==='ended')&&view()?.supported){<div class="empty"><b>No eligible browser tab</b><span>Open the recording browser above. If it is already open, navigate to an allowed project page and refresh.</span></div>}
    </section>
  `

})
export class FlowRecordingComponent implements OnInit,OnChanges,OnDestroy {
  @Input() projectId=''; @Input() workflowId=''; @Input() snapshot:StudioDraftSnapshot|null=null; @Input() disabled=false; @Input() branchRequest:BranchSuffixRequest|null=null; @Output() updated=new EventEmitter<{snapshot:StudioDraftSnapshot;workflowId:string;branchSuffix?:BranchSuffixRequest}>(); @Output() testFlowRequested=new EventEmitter<string>();
  readonly view=signal<RecordingView|null>(null); readonly sessionId=signal(''); readonly flowName=signal(''); readonly startScreen=signal(''); readonly steps=signal<ReviewStep[]>([]); readonly busy=signal(false); readonly error=signal(''); readonly success=signal('');
  readonly branchCapture=signal<BranchSuffixRequest|null>(null);
  readonly discardedFlowId=signal('');
  readonly discardReviewPending=signal(false);
  selectedTabLabel():string|undefined{
    const id=this.branchCapture()?.browserSessionId??this.sessionId();
    return this.view()?.browser_sessions.find(item=>item.browser_session_id===id)?.label;
  }
  async discardReview():Promise<void>{const current=this.view();if(this.busy()||current?.status!=='ended'||!current.flow_id||!this.projectId)return;this.beginAction();this.error.set('');this.success.set('');try{const response=await fetch('/studio/api/flow-recording/discard',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({project_id:this.projectId,flow_id:current.flow_id})}),data=await response.json() as RecordingView&{message?:string};if(!response.ok)throw new Error(data.message??'Studio could not discard this review.');this.discardedFlowId.set(current.flow_id);this.discardReviewPending.set(false);this.steps.set([]);this.view.set(data);this.success.set('Review discarded. Any saved drafts were kept.');}catch(error){this.error.set(error instanceof Error?error.message:'Studio could not discard this review.');}finally{this.busy.set(false);}}
  private seenBranchRequest='';
  private pollTimer:ReturnType<typeof setInterval>|undefined;
  private refreshGeneration=0;
  private refreshPending=false;
  private beginAction():void{
    // An in-flight status poll must not overwrite the result of an operator action.
    ++this.refreshGeneration;this.refreshPending=false;this.busy.set(true);
  }
  constructor(private api:StudioDraftApi){}
  ngOnChanges(changes:SimpleChanges):void{if(!changes['branchRequest'])return;const request=this.branchRequest;if(!request){this.branchCapture.set(null);return;}if(request.requestId===this.seenBranchRequest)return;this.seenBranchRequest=request.requestId;if(this.view()?.status==='active'||this.view()?.status==='paused'){this.error.set('Stop or finish the current recording before starting a branch suffix.');this.branchCapture.set(null);return;}this.branchCapture.set(request);this.flowName.set(`Record ${request.branchLabel} suffix`);this.sessionId.set(request.browserSessionId);this.startScreen.set('');this.steps.set([]);this.success.set('Checkpoint confirmed. Recording will begin only when you press Start on the same authorized tab.');void this.refresh();}
  ngOnInit():void{void this.refresh();this.pollTimer=setInterval(()=>{
    const view=this.view(),recovering=view?.status==='ended'&&view.locator_pick?.status==='stale'&&!this.branchCapture();
    // A stale pick can coincide with a temporary tab; keep refreshing so that returning
    // to the exact original browser tab restores eligibility without losing review edits.
    if((view?.status==='active'||view?.locator_pick?.status==='active'||recovering)&&!this.busy())void this.refresh(true);
  },450);}
  ngOnDestroy():void{++this.refreshGeneration;if(this.pollTimer)clearInterval(this.pollTimer);}
  value(event:Event):string{return(event.target as HTMLInputElement|HTMLSelectElement).value;}
  checked(event:Event):boolean{return(event.target as HTMLInputElement).checked;}
  screens():string[]{return readKnowledgeRecords(this.snapshot?.files??[]).filter(row=>row.doc.kind==='screen').map(row=>String(row.doc.id));}
  statusLabel():string{return({active:'Recording',paused:'Paused',ended:'Review draft',idle:'Ready'})[this.view()?.status??'idle'];}
  canTestSavedDraft():boolean{const status=this.view()?.status,state=this.snapshot;return Boolean(this.workflowId&&state?.draft_revision&&!state.stale&&state.validation.valid&&!this.disabled&&status&&status!=='active'&&status!=='paused');}
  testSavedDraft():void{if(this.canTestSavedDraft())this.testFlowRequested.emit(this.workflowId);}
  async refresh(silent=false, preferOperator=false):Promise<void>{if(this.busy()||(silent&&this.refreshPending))return;const generation=++this.refreshGeneration;this.refreshPending=true;try{const response=await fetch('/studio/api/flow-recording',{credentials:'same-origin',headers:{Accept:'application/json'}});const data=await response.json() as RecordingView&{message?:string};if(generation!==this.refreshGeneration||this.busy())return;if(!response.ok)throw new Error(data.message??'Could not read flow recording status.');this.view.set(data);const branch=this.branchCapture();if(branch&&!data.browser_sessions.some(item=>item.browser_session_id===branch.browserSessionId)){this.branchCapture.set(null);this.error.set('The exact discovered browser tab is no longer available. Refresh discovery and restore the checkpoint on an eligible tab before trying again.');return;}if(branch){this.sessionId.set(branch.browserSessionId);}else if(data.status==='ended'&&data.locator_pick?.status==='stale'){if(!data.browser_sessions.some(item=>item.browser_session_id===this.sessionId()))this.sessionId.set(data.recovery_browser_session_id??'');}else if((preferOperator&&data.status!=='active'&&data.status!=='paused')||!data.browser_sessions.some(item=>item.browser_session_id===this.sessionId()))this.sessionId.set((data.browser_sessions.find(item=>item.operator_owned)??data.browser_sessions[0])?.browser_session_id??'');if(data.flow_name&&!this.flowName())this.flowName.set(data.flow_name);if(data.start_screen&&!this.startScreen())this.startScreen.set(data.start_screen);if(data.status==='active'||data.status==='paused')this.steps.set(this.toReviewSteps(data.steps,data.flow_id,Boolean(branch)));else if(data.status==='ended'&&this.steps().length===0&&data.flow_id!==this.discardedFlowId())this.steps.set(this.toReviewSteps(data.steps,data.flow_id,Boolean(branch)));if(!silent)this.error.set('');}catch(error){if(!silent&&generation===this.refreshGeneration&&!this.busy())this.error.set(error instanceof Error?error.message:'Recording is unavailable.');}finally{if(generation===this.refreshGeneration)this.refreshPending=false;}}
  private toReviewSteps(actions:RecordingAction[],flowId='recorded_flow',omitSyntheticStart=false):ReviewStep[]{const steps:ReviewStep[]=[];for(const [index,item] of actions.entries()){
      if(item.kind==='navigate'){const route=item.route??'/';const isInitial=index===0&&!item.label;if(omitSyntheticStart&&isInitial)continue;steps.push({id:`${flowId}_${index+1}`,action:isInitial?'navigate':'wait',label:isInitial?'Open starting screen':`Verify route after operator action: ${route}`,value:route,condition:'url',ambiguous:route.includes(':segment'),source:item});continue;}
      const target=item.target?{...item.target}:undefined,candidates=item.candidates?.filter(candidate=>candidate.verified===true).slice(0,5),targetVerified=Boolean(target&&(candidates?.some(candidate=>JSON.stringify(candidate.target)===JSON.stringify(target))||(!candidates?.length&&item.ambiguous!==true))),ambiguous=item.ambiguous===true||!target||!targetVerified;
      if(item.kind==='click')steps.push({id:`${flowId}_${index+1}`,action:'click',label:`Click ${item.label||'unlabeled control'}`,target,targetVerified,candidates,ambiguous,source:item});
      else if(item.kind==='fill_placeholder')steps.push({id:`${flowId}_${index+1}`,action:'fill',label:`Enter ${item.label||'field'} (placeholder only)`,target,targetVerified,candidates,value:'',ambiguous,source:item});
      else if(item.kind==='select')steps.push({id:`${flowId}_${index+1}`,action:'select',label:`Select ${item.choice||'option'} in ${item.label||'control'}`,target,targetVerified,candidates,value:item.choice_value??'',ambiguous:ambiguous||!item.choice_value,source:item});
      else if(item.kind==='press')steps.push({id:`${flowId}_${index+1}`,action:'press',label:`Press ${item.key||'key'}${item.label?` in ${item.label}`:''}`,target,targetVerified,candidates,key:item.key||'Enter',ambiguous,source:item});
    }return steps;}
  async browserSession(action:'start'|'close'|'remember'|'forget'):Promise<void>{
    if(!this.projectId)return;this.beginAction();this.error.set('');this.success.set('');
    try{
      const response=await fetch('/studio/api/flow-recording/browser-session/'+action,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({project_id:this.projectId})});
      const data=await response.json() as RecordingView&{message?:string};if(!response.ok)throw new Error(data.message??'Studio could not update its recording browser.');this.view.set(data);
      if(!this.branchCapture())this.sessionId.set(data.browser_sessions[0]?.browser_session_id??'');
      this.success.set(action==='start'?'Dedicated recording browser opened. Navigate to the starting screen, then start recording.':action==='close'?'Dedicated recording browser closed.':action==='remember'?'Remembering is on for this project. Sign in normally in the Studio browser; previous temporary browser state was not copied.':'Saved browser session forgotten. Open the browser and sign in again if needed.');
    }catch(error){this.error.set(error instanceof Error?error.message:'Studio could not update its recording browser.');}finally{this.busy.set(false);}
  }
  selectedTabAvailable(): boolean { const selected = this.branchCapture()?.browserSessionId ?? this.sessionId(); return this.view()?.browser_sessions.some(item => item.browser_session_id === selected) ?? false; }
  locatorPickFor(step:ReviewStep):NonNullable<RecordingView['locator_pick']>|undefined{const pick=this.view()?.locator_pick;return pick?.status==='active'&&pick.step_id===step.id?pick:undefined;}
  locatorPickNoticeFor(step:ReviewStep):string|undefined{const pick=this.view()?.locator_pick;return pick?.status!=='active'&&pick?.step_id===step.id?pick.notice:undefined;}
  canStartLocatorPick(step:ReviewStep):boolean{const view=this.view(),pick=view?.locator_pick,session=view?.browser_sessions.find(item=>item.browser_session_id===this.sessionId());return Boolean(!this.disabled&&!this.busy()&&this.projectId&&view?.status==='ended'&&view.flow_id&&step.source.kind!=='navigate'&&typeof step.source.at==='number'&&!step.candidates?.length&&(!step.target||step.ambiguous)&&(!pick||pick.status!=='active')&&session?.operator_owned&&session.browser_session_id===view.recovery_browser_session_id);}
  async startLocatorPick(step:ReviewStep):Promise<void>{const view=this.view();if(!view?.flow_id||!this.canStartLocatorPick(step)||typeof step.source.at!=='number')return;this.beginAction();this.error.set('');this.success.set('');try{const response=await fetch('/studio/api/flow-recording/pick-start',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({project_id:this.projectId,browser_session_id:this.sessionId(),step_id:step.id,source_at:step.source.at})}),data=await response.json() as RecordingView&{message?:string};if(!response.ok)throw new Error(data.message??'Studio could not start locator recovery.');this.view.set(data);this.success.set('Hover the intended control in the dedicated browser. Studio will highlight it without clicking it.');}catch(error){this.error.set(error instanceof Error?error.message:'Studio could not start locator recovery.');}finally{this.busy.set(false);}}
  async previewLocatorPick(candidate:WorkflowLocatorCandidate):Promise<void>{const pick=this.view()?.locator_pick;if(!this.projectId||pick?.status!=='active'||!pick.preview_id||candidate.verified!==true||!pick.candidates?.some(item=>locatorReviewJson(item.target)===locatorReviewJson(candidate.target)))return;this.beginAction();this.error.set('');this.success.set('');try{const response=await fetch('/studio/api/flow-recording/pick-preview',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({project_id:this.projectId,request_id:pick.request_id,preview_id:pick.preview_id,target:candidate.target})}),data=await response.json() as RecordingView&{message?:string};if(!response.ok)throw new Error(data.message??'That option could not be previewed on the highlighted control.');this.view.set(data);this.success.set(`Previewed ${candidate.description} on the same highlighted control. No application action was run.`);}catch(error){this.error.set(error instanceof Error?error.message:'That option could not be previewed on the highlighted control.');}finally{this.busy.set(false);}}
  async acceptLocatorPick(candidate:WorkflowLocatorCandidate):Promise<void>{const before=this.view(),pick=before?.locator_pick;if(!this.projectId||pick?.status!=='active'||!pick.preview_id||candidate.verified!==true||!pick.candidates?.length||!pick.candidates.some(item=>locatorReviewJson(item.target)===locatorReviewJson(candidate.target)))return;const shownCandidates=structuredClone(pick.candidates);this.beginAction();this.error.set('');this.success.set('');try{const response=await fetch('/studio/api/flow-recording/pick-accept',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({project_id:this.projectId,request_id:pick.request_id,preview_id:pick.preview_id,target:candidate.target})}),data=await response.json() as RecordingView&{message?:string};if(!response.ok)throw new Error(data.message??'The highlighted control could not be verified.');const rawIndex=data.flow_id?data.steps.findIndex((_,index)=>`${data.flow_id}_${index+1}`===pick.step_id):-1,source=rawIndex>=0?data.steps[rawIndex]:undefined;if(data.locator_pick?.status!=='selected'||!source?.target||!source.candidates?.length||locatorReviewJson(source.target)!==locatorReviewJson(candidate.target)||!sameVerifiedCandidates(source.candidates,shownCandidates))throw new Error('Studio could not verify that exact option against the current highlighted control. Choose it again.');const list=this.steps().map(item=>item.id===pick.step_id?{...item,target:structuredClone(source.target),targetVerified:true,candidates:structuredClone(source.candidates),ambiguous:item.action==='select'&&!item.value,source}:item);if(!list.some(item=>item.id===pick.step_id))throw new Error('The reviewed step changed. Refresh the recording before choosing a target.');this.steps.set(list);this.view.set(data);this.success.set('Verified locator option added to this step. Other steps and their order were kept.');}catch(error){this.error.set(error instanceof Error?error.message:'The highlighted control could not be verified.');}finally{this.busy.set(false);}}
  async cancelLocatorPick():Promise<void>{const pick=this.view()?.locator_pick;if(!this.projectId||pick?.status!=='active')return;this.beginAction();this.error.set('');try{const response=await fetch('/studio/api/flow-recording/pick-cancel',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({project_id:this.projectId,request_id:pick.request_id})}),data=await response.json() as RecordingView&{message?:string};if(!response.ok)throw new Error(data.message??'The locator review is no longer active.');this.view.set(data);this.success.set(data.locator_pick?.notice??'Target picking was cancelled. The recording is still available.');}catch(error){this.error.set(error instanceof Error?error.message:'The locator review is no longer active.');}finally{this.busy.set(false);}}
  isSelectedLocator(step:ReviewStep,candidate:WorkflowLocatorCandidate):boolean{return Boolean(step.target&&JSON.stringify(step.target)===JSON.stringify(candidate.target));}
  useCandidate(index:number,candidate:WorkflowLocatorCandidate):void{if(candidate.verified!==true)return;const list=this.steps().map(item=>({...item})),step=list[index];if(!step)return;step.target=structuredClone(candidate.target);step.targetVerified=true;step.ambiguous=step.action==='select'&&!step.value;this.steps.set(list);this.success.set('Verified locator selected. Preview it against the current tab before saving.');}
  async previewCandidate(candidate:WorkflowLocatorCandidate):Promise<void>{const browserSessionId=this.branchCapture()?.browserSessionId??this.sessionId();if(!this.projectId||!browserSessionId)return;this.beginAction();this.error.set('');this.success.set('');try{const refreshed=await fetch('/studio/api/flow-recording',{credentials:'same-origin',headers:{Accept:'application/json'}}),view=await refreshed.json() as RecordingView&{message?:string};if(!refreshed.ok)throw new Error(view.message??'Could not refresh the selected browser tab.');this.view.set(view);if(!view.browser_sessions.some(item=>item.browser_session_id===browserSessionId))throw new Error('The selected browser tab is no longer available. Refresh and choose the active tab again.');const response=await fetch('/studio/api/flow-recording/preview',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({project_id:this.projectId,browser_session_id:browserSessionId,target:candidate.target})}),data=await response.json() as{message?:string};if(!response.ok)throw new Error(data.message??'Could not preview this locator on the selected tab.');this.success.set(data.message??'One matching control is highlighted briefly on the selected tab.');}catch(error){this.error.set(error instanceof Error?error.message:'Could not preview this locator on the selected tab.');}finally{this.busy.set(false);}}
  async act(action:'start'|'pause'|'resume'|'stop'|'undo',submittedFlowName?:string):Promise<void>{const view=this.view();if(action==='start'&&submittedFlowName!==undefined)this.flowName.set(submittedFlowName);if(!view||!this.projectId||(action==='start'&&!this.selectedTabAvailable()))return;this.beginAction();this.error.set('');this.success.set('');try{const body={project_id:this.projectId,...(action==='start'?{browser_session_id:this.branchCapture()?.browserSessionId??this.sessionId(),flow_name:this.flowName().trim(),...(this.startScreen()?{start_screen:this.startScreen()}:{})}:{})};const response=await fetch(`/studio/api/flow-recording/${action}`,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify(body)});const data=await response.json() as RecordingView&{message?:string};if(!response.ok)throw new Error(data.message??'Studio could not update the recording.');this.view.set(data);this.steps.set(this.toReviewSteps(data.steps,data.flow_id,Boolean(this.branchCapture())));if(action==='start'){this.discardedFlowId.set('');this.discardReviewPending.set(false);this.success.set('Recording started on the selected active tab. The current screen is only observed, not opened by Studio.');}if(action==='stop'){this.success.set('Capture stopped. Review the steps below; nothing has been saved or run.');}if(action==='undo')this.success.set('Removed the latest captured event.');}catch(error){this.error.set(error instanceof Error?error.message:'Studio could not update the recording.');}finally{this.busy.set(false);}}
  edit(index:number,key:'label'|'notes'|'fixture'|'value'|'key',value:string):void{const list=this.steps().map(item=>({...item}));const step=list[index];if(!step)return;if(key==='label')step.label=value;else if(key==='notes')step.notes=value;else if(key==='fixture')step.fixture=value;else if(key==='value'){step.value=value;if(step.action==='select')step.ambiguous=!step.targetVerified||!value;}else step.key=value;this.steps.set(list);}
  targetField(index:number,key:'role'|'name'|'value',value:string):void{const list:ReviewStep[]=this.steps().map(item=>({...item,target:item.target?{...item.target}:{by:'role'}}));const step=list[index]!;if(key==='value')step.target={by:step.target?.['by']??'label',value};else step.target={...step.target,[key]:value};step.targetVerified=false;step.ambiguous=true;this.steps.set(list);}
  changeTarget(index:number,by:string):void{const list:ReviewStep[]=this.steps().map(item=>({...item,target:{by}}));const step=list[index]!;step.target=by==='role'?{by,role:'button'}:{by,value:''};step.targetVerified=false;step.ambiguous=true;this.steps.set(list);}
  toggleFixture(index:number,enabled:boolean):void{const list=this.steps().map(item=>({...item}));const step=list[index]!;step.useFixture=enabled;if(!enabled)step.fixture='';this.steps.set(list);}
  move(index:number,direction:-1|1):void{const next=index+direction,list=[...this.steps()];if(next<0||next>=list.length)return;[list[index],list[next]]=[list[next]!,list[index]!];this.steps.set(list);}
  remove(index:number):void{this.steps.set(this.steps().filter((_,i)=>i!==index));}
  addVerification(index:number):void{const source=this.steps()[index];if(!source?.target)return;const copy:ReviewStep={...source,id:`${source.id}_check`,action:'assert',label:`Verify ${source.label.replace(/^Click |^Enter |^Select /,'')} is visible`,condition:'visible',ambiguous:source.ambiguous,source:source.source,verification:true};const list=[...this.steps()];list.splice(index+1,0,copy);this.steps.set(list);}
  incompleteDraft():WorkflowDoc|undefined{return readWorkflowFiles(this.snapshot?.files??[]).find(file=>file.isDraft&&file.doc.id===this.workflowId&&file.doc['recording_review']===true)?.doc;}
  async resumeSavedReview():Promise<void>{
    const doc=this.incompleteDraft(),view=this.view(),snapshot=this.snapshot;if(!doc||!snapshot||!snapshot.draft_revision||snapshot.stale||!this.projectId||!this.selectedTabAvailable()||this.busy()||view?.status==='active'||view?.status==='paused')return;
    if(view?.status==='ended'&&view.flow_id!==doc.id&&this.steps().length&&!confirm('Replace the current review with this saved incomplete recording? Any unsaved review edits will be lost.'))return;
    this.beginAction();this.error.set('');this.success.set('');
    try{
      const response=await fetch('/studio/api/flow-recording/restore-draft',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({project_id:this.projectId,browser_session_id:this.sessionId(),workflow_id:doc.id,source_revision:snapshot.source_revision,draft_revision:snapshot.draft_revision})});
      const data=await response.json() as RecordingView&{message?:string};if(!response.ok||data.steps.length!==doc.steps.length)throw new Error(data.message??'Could not restore the incomplete recording.');
      this.view.set(data);this.flowName.set(doc.name);this.startScreen.set(doc.start_screen??'');this.discardedFlowId.set('');this.branchCapture.set(null);
      this.steps.set(doc.steps.map((step,index)=>{
        const source=data.steps[index]!,target=source.target,generated=typeof step.value==='string'&&/^\$\{\{ variables\.[A-Za-z0-9_]+ \}\}$/.test(step.value);
        return {id:`${doc.id}_${index+1}`,action:step.action,label:step.label??`Step ${index+1}`,notes:step.notes,target,targetVerified:Boolean(target),candidates:source.candidates,value:step.action==='navigate'?step.path:step.action==='wait'?step.target:step.value,key:step.key,condition:step.condition,ambiguous:source.ambiguous===true||!target&& !['navigate','wait'].includes(step.action),source,useFixture:step.action==='fill'&&!generated&&typeof step.value==='string',fixture:step.action==='fill'&&!generated?step.value:undefined,verification:step.action==='assert'||step.action==='wait'};
      }));
      this.success.set('Saved recording restored. Pick the intended control in the dedicated browser; no step has run.');
    }catch(error){this.error.set(error instanceof Error?error.message:'Could not restore the incomplete recording.');}finally{this.busy.set(false);}
  }
  private makeDoc():WorkflowDoc{const view=this.view();if(!view?.flow_id)throw new Error('Recording is unavailable. Stop and refresh before saving.');const inputSteps:any[]=[],inputs:Record<string,any>={},variables:Record<string,any>={};let unresolved=false;for(const [index,item] of this.steps().entries()){
      const base:any={id:`step_${index+1}`,label:item.label.trim()||`Step ${index+1}`,...(item.notes?.trim()?{notes:item.notes.trim()}: {})};
      if(item.action==='navigate'){base.action='navigate';base.path=item.value||'/';}
      else if(item.action==='wait'){base.action='wait';base.condition='url';base.target=item.value||'/';}
      else if(item.action==='assert'){base.action='assert';base.condition='visible';if(item.target&&item.targetVerified)base.target=item.target;else unresolved=true;if(item.candidates?.length)base.locator_candidates=item.candidates;}
      else if(['click','fill','select','press'].includes(item.action)){base.action=item.action;if(item.target&&item.targetVerified)base.target=item.target;else unresolved=true;if(item.candidates?.length)base.locator_candidates=item.candidates;
        if(item.action==='fill'){
          if(item.useFixture){if(!item.fixture)unresolved=true;else base.value=item.fixture;}
          else{const suggested=(item.source.label??'field').toLowerCase().replace(/[^a-z0-9]+/g,'_').replace(/^_+|_+$/g,'').slice(0,36)||'field';let name=`${suggested}_${index+1}`;while(inputs[name])name+=`_${index+1}`;inputs[name]={type:'string',required:true};variables[name]={source:'flow',type:'string'};base.value=`\${{ variables.${name} }}`;}
        }
        if(item.action==='select'){if(item.value)base.value=item.value;else unresolved=true;}
        if(item.action==='press')base.key=item.key??'Enter';
      }
      inputSteps.push(base);
    }
    if(inputSteps.length<(this.branchCapture()?1:2))throw new Error(this.branchCapture()?'Record at least one suffix action, then review and save the flow.':'Record at least one operator action, then review and save the flow.');
    const id=view.flow_id;return{schema_version:1,kind:'workflow',id,name:this.flowName().trim()||view.flow_name||id,steps:inputSteps,...(unresolved?{recording_review:true}:{}),...(this.startScreen()?{start_screen:this.startScreen()}:{}),...(Object.keys(inputs).length?{inputs,variables}:{})};}
  async saveDraft():Promise<void>{if(this.discardedFlowId()&&this.discardedFlowId()===this.view()?.flow_id)return;const state=this.snapshot;if(!state||state.stale){this.error.set('Project files changed outside Studio. Reload before saving a flow.');return;}this.beginAction();this.error.set('');this.success.set('');try{
      const doc=this.makeDoc(),path=`knowledge/workflows/${doc.id}.json`,latest=await this.api.get();if(latest.stale)throw new Error('Project files changed outside Studio. Reload before saving.');const existing=readKnowledgeRecords(latest.files).find(row=>row.doc.kind==='workflow'&&row.doc.id===doc.id);const current=latest.files.find(file=>file.path===path),original=state.files.find(file=>file.path===path);if(existing&&(!current?.is_draft||!original?.is_draft||current.content!==original.content||existing.doc.recording_review!==true||latest.source_paths.includes(path)))throw new Error(`Flow ${doc.id} changed or already exists. Reload before saving to avoid replacing another workflow.`);if(latest.source_paths.includes(path)&&!latest.deletions.includes(path))throw new Error(`The file path ${path} already exists. Refresh before saving.`);
      const changes=mergeDraftChanges(latest,new Map([[path,dumpWorkflow(doc,path)]]));const saved=await this.api.save({base_revision:latest.source_revision,draft_revision:latest.draft_revision,changes},this.projectId);if(saved.stale)throw new Error('Project files changed while saving. Reload and retry.');const refreshed=await this.api.get(),branchSuffix=doc['recording_review']?undefined:this.branchCapture()??undefined;this.updated.emit({snapshot:refreshed,workflowId:doc.id,...(branchSuffix?{branchSuffix}:{})});this.snapshot=refreshed;this.success.set(doc['recording_review']?'Incomplete flow draft saved. Resolve the remaining steps before testing or publishing.':saved.validation.valid?'Reviewed flow saved and validated as a draft. It has not been published or run.':'Flow saved as an unpublished draft. Review the Project validation issues before publishing.');
    }catch(error){this.error.set(error instanceof Error?error.message:'The reviewed flow draft was not saved.');}finally{this.busy.set(false);}}
}
