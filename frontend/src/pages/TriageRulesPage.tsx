import { Pagination } from '../components/Pagination';
import { useClientPagination } from '../app/pagination';
import { PageHeader } from '../components/PageHeader';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { FormModal } from '../components/FormModal';
import { Icon } from '../components/Icon';
import type { RuleFields, StaffUser, TriageCondition, TriageRule } from '../app/admin-types';
import { errorMessage, type Api } from '../app/api';
import { label } from '../app/format';
import { useFormRequest, useResource } from '../app/resource';
import { Loading, ReadError } from '../components/ReadState';

const BASE_RULE: RuleFields = {
  name: '', description: null, isEnabled: true, conditionLogic: 'and', conditions: [],
  outcomeType: 'require_acceptances', requiredAcceptances: 1, eligibleGroup: 'all_clinicians',
  eligibleUserIds: null, priority: 'normal', rejectionReason: null,
};
const FIELDS = {
  urgency: 'Urgency', specialty: 'Specialty', referring_practice: 'Referring practice', patient_age: 'Patient age',
};
const OPERATORS = {
  equals: 'Equals', not_equals: 'Does not equal', is_one_of: 'Is one of', greater_than: 'Greater than', less_than: 'Less than',
};
const URGENCY = ['routine', 'soon', 'urgent'];
const SPECIALTIES = ['cardiology', 'dermatology', 'orthopaedics', 'neurology', 'gastroenterology', 'other'];
type ConditionDraft = Omit<TriageCondition, 'value'> & { value: string };
type ReviewerDirectory = ReturnType<typeof useResource<StaffUser[] | null>>;

const REVIEWER_GROUPS = {
  all_clinicians: 'All Clinicians', all_admins: 'All Admins', named_users: 'Named reviewers',
};

function describeCondition({ field, operator, value }: TriageCondition) {
  const values = Array.isArray(value) ? value : [value];
  const display = values.map((item) =>
    field === 'urgency' || field === 'specialty' ? label(String(item)) : String(item));
  return `${FIELDS[field]} ${OPERATORS[operator].toLowerCase()} ${display.join(', ')}`;
}

function conditionSummary(rule: TriageRule) {
  if (rule.conditions?.length === 1) return describeCondition(rule.conditions[0]);
  if (rule.conditions?.length) {
    const examples = rule.conditions.slice(0, 2).map(describeCondition).join(' / ');
    return `${rule.conditions.length} conditions (${rule.conditionLogic === 'or' ? 'any' : 'all'}) · ${examples}`;
  }
  return rule.conditions?.length === 0 && rule.outcomeType === 'require_acceptances' && rule.conditionLogic === 'and'
    ? 'Matches all referrals' : 'No conditions listed';
}

function assignmentSummary(rule: TriageRule, reviewers: StaffUser[] | null) {
  if (rule.outcomeType === 'auto_reject') return 'Automatic rejection';
  if (rule.eligibleGroup === 'named_users') {
    const ids = rule.eligibleUserIds ?? [];
    const name = ids.length === 1 ? reviewers?.find((user) => user.id === ids[0])?.name : undefined;
    return `Assigned to · ${name ?? `${ids.length} named ${ids.length === 1 ? 'reviewer' : 'reviewers'}`}`;
  }
  return rule.eligibleGroup ? `Assigned to · ${REVIEWER_GROUPS[rule.eligibleGroup]}` : 'No reviewer group configured';
}

export function TriageRulesPage({ api }: { api: Api }) {
  const { result, reload } = useResource(api.listRules);
  const [editing, setEditing] = useState<TriageRule | 'new'>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('all');
  const [openActions, setOpenActions] = useState<string>();
  const actionArea = useRef<HTMLDivElement>(null);
  const actionTrigger = useRef<HTMLButtonElement>(null);
  const [needReviewers, setNeedReviewers] = useState(false);
  const requestReviewers = useCallback(() => setNeedReviewers(true), []);
  const addButton = useRef<HTMLButtonElement>(null);
  const request = useFormRequest();
  const loadReviewers = useCallback(async (signal: AbortSignal) => {
    if (!needReviewers) return null;
    let cursor: string | undefined;
    const eligible: StaffUser[] = [];
    do {
      const page = await api.listUsers(signal, cursor);
      if (signal.aborted) return null;
      eligible.push(...page.users.filter(({ role, active }) => active && role !== 'coordinator'));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return eligible.sort((a, b) => a.name.localeCompare(b.name));
  }, [api, needReviewers]);
  const reviewers = useResource(loadReviewers);
  useEffect(() => {
    if (result.type === 'ready' && result.value.rules.some((rule) => rule.eligibleGroup === 'named_users')) {
      requestReviewers();
    }
  }, [result, requestReviewers]);

  useEffect(() => {
    if (!openActions) return;
    function dismissOutside(event: PointerEvent) {
      if (!actionArea.current?.contains(event.target as Node)) setOpenActions(undefined);
    }
    document.addEventListener('pointerdown', dismissOutside);
    return () => document.removeEventListener('pointerdown', dismissOutside);
  }, [openActions]);

  function closeActions() {
    actionTrigger.current?.focus({ preventScroll: true });
    setOpenActions(undefined);
  }

  async function change(action: (signal: AbortSignal) => Promise<unknown>, success: string) {
    setBusy(true); setError(''); setMessage('');
    const signal = request();
    try {
      await action(signal);
      if (!signal.aborted) { setMessage(success); reload(); }
    } catch (failure) {
      if (!signal.aborted) setError(errorMessage(failure));
    } finally { if (!signal.aborted) setBusy(false); }
  }
  function move(rules: TriageRule[], index: number, offset: number) {
    const ids = rules.map(({ id }) => id);
    [ids[index], ids[index + offset]] = [ids[index + offset], ids[index]];
    void change((signal) => api.reorderRules(ids, signal), 'Rule order saved.');
  }
  function openEditor(trigger: HTMLButtonElement, rule: TriageRule | 'new') {
    trigger.focus({ preventScroll: true });
    setEditing(rule);
  }

  const rules = result.type === 'ready' ? result.value.rules : [];
  const active = rules.filter((rule) => rule.isEnabled).length;
  const nameQuery = query.trim().toLowerCase();
  const visible = rules.map((rule, index) => ({ rule, index })).filter(({ rule }) =>
    rule.name.toLowerCase().includes(nameQuery) && (status === 'all' || rule.isEnabled === (status === 'active')));
  const page = useClientPagination(visible, JSON.stringify([nameQuery, status]));
  const reviewerNames = reviewers.result.type === 'ready' ? reviewers.result.value : null;
  return <>
    <PageHeader title="Triage Rules" description="Manage automatic referral assignment rules.">
      <button ref={addButton} type="button" aria-haspopup="dialog" disabled={busy}
        onClick={(event) => openEditor(event.currentTarget, 'new')}><Icon name="plus" />Add Rule</button>
    </PageHeader>
    {error && <p role="alert" className="notice error">{error}</p>}
    {message && <p role="status" className="notice success">{message}</p>}
    {editing && <RuleForm key={editing === 'new' ? 'new' : editing.id} api={api} rule={editing === 'new' ? undefined : editing}
      reviewers={reviewers} requestReviewers={requestReviewers}
      close={() => setEditing(undefined)} saved={() => {
        addButton.current?.focus({ preventScroll: true });
        setEditing(undefined); setMessage('Rule saved.'); reload();
      }} />}
    {result.type === 'loading' && <Loading>Loading triage rules…</Loading>}
    {result.type === 'failed' && <ReadError message={result.message} retry={reload} />}
    {result.type === 'ready' && <>
      <dl className="triage-stats" aria-label="Rule summary">
        <div className="panel"><dt>All Rules</dt><dd>{rules.length}</dd></div>
        <div className="panel"><dt>Active Rules</dt><dd>{active}</dd></div>
        <div className="panel"><dt>Inactive Rules</dt><dd>{rules.length - active}</dd></div>
      </dl>
      <section className="triage-rule-management" aria-label="Manage triage rules">
        <div className="form-stack triage-rule-toolbar">
          <label>Search rules<input type="search" placeholder="Search by rule name" value={query}
            onChange={(event) => setQuery(event.target.value)} /></label>
          <label>Status<select value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="all">All</option><option value="active">Active</option><option value="inactive">Inactive</option>
          </select></label>
        </div>
        {visible.length > 0 && <p className="field-help">
          The first active rule that matches decides triage.
          {(nameQuery || status !== 'all') && ' Move actions use the full rule order.'}
        </p>}
        {visible.length ? <><ol className="triage-rule-cards">
          {page.items.map(({ rule, index }) => {
            const menuOpen = openActions === rule.id;
            const conditions = conditionSummary(rule);
            const assignment = assignmentSummary(rule, reviewerNames);
            return <li className="triage-rule-card" key={rule.id}>
              <div className="triage-card-content">
                <div className="triage-card-heading">
                  <h3>{rule.name}</h3>
                  <span className="triage-card-meta">Order <strong>{rule.sortOrder}</strong>
                    {rule.priority && <> · {label(rule.priority)} priority</>}</span>
                  <span className={`badge ${rule.isEnabled ? 'positive' : 'inactive'}`}>{rule.isEnabled ? 'Active' : 'Inactive'}</span>
                </div>
                <p className="triage-card-summary">
                  <span title={conditions}>{conditions}</span>
                  <span className="triage-summary-separator" aria-hidden="true">|</span>
                  <span title={assignment}>{assignment}</span>
                </p>
              </div>
              <div className="triage-action-area" ref={menuOpen ? actionArea : undefined}
                onBlur={(event) => {
                  if (menuOpen && !event.currentTarget.contains(event.relatedTarget)) setOpenActions(undefined);
                }}
                onKeyDown={(event) => {
                  if (menuOpen && event.key === 'Escape') {
                    event.preventDefault();
                    closeActions();
                  }
                }}>
                <button type="button" className="secondary icon-button triage-action-trigger" ref={menuOpen ? actionTrigger : undefined}
                  aria-label={`Actions for ${rule.name}`} aria-expanded={menuOpen}
                  aria-controls={menuOpen ? `triage-actions-${rule.id}` : undefined}
                  onClick={(event) => {
                    event.currentTarget.focus({ preventScroll: true });
                    setOpenActions(menuOpen ? undefined : rule.id);
                  }}><Icon name="more" /></button>
                {menuOpen && <div id={`triage-actions-${rule.id}`} className="triage-action-menu" role="group" aria-label="Rule actions">
                  <button type="button" aria-label={`Edit ${rule.name}`} aria-haspopup="dialog" disabled={busy}
                    onClick={() => { closeActions(); setEditing(rule); }}>Edit</button>
                  <button type="button" disabled={busy} onClick={() => {
                    closeActions();
                    void change((signal) => api.enableRule(rule.id, !rule.isEnabled, signal),
                      rule.isEnabled ? 'Rule disabled.' : 'Rule enabled.');
                  }}>{rule.isEnabled ? 'Deactivate' : 'Activate'}</button>
                  <button type="button" disabled={busy || index === 0} aria-label={`Move ${rule.name} up`}
                    onClick={() => { closeActions(); move(rules, index, -1); }}>Move up</button>
                  <button type="button" disabled={busy || index + 1 === rules.length} aria-label={`Move ${rule.name} down`}
                    onClick={() => { closeActions(); move(rules, index, 1); }}>Move down</button>
                  <a href={`#/audit?type=triage_rule&id=${encodeURIComponent(rule.id)}`} onClick={closeActions}>Rule history</a>
                  <button type="button" className="triage-delete-action" disabled={busy} onClick={() => {
                    closeActions();
                    if (window.confirm(`Delete the triage rule “${rule.name}”?`)) void change((signal) => api.deleteRule(rule.id, signal), 'Rule deleted.');
                  }}>Delete</button>
                </div>}
              </div>
            </li>;
          })}
        </ol>
        <Pagination label="Triage rule pages" {...page.controls} />
        </> : <p className="notice empty-state" role="status">{rules.length
          ? 'No rules match these filters.' : 'No triage rules. The default requires one Clinician acceptance.'}</p>}
      </section>
    </>}
  </>;
}

function RuleForm({ api, rule, close, saved, reviewers, requestReviewers }: {
  api: Api; rule?: TriageRule; close: () => void; saved: () => void;
  reviewers: ReviewerDirectory; requestReviewers: () => void;
}) {
  const [fields, setFields] = useState<RuleFields>(() => {
    if (!rule) return BASE_RULE;
    const { id: _, ...values } = rule;
    // The API returns display metadata alongside the editable fields.
    return Object.fromEntries(Object.keys(BASE_RULE).map((key) =>
      [key, values[key as keyof RuleFields] ?? BASE_RULE[key as keyof RuleFields]])) as unknown as RuleFields;
  });
  const [conditions, setConditions] = useState<ConditionDraft[]>((rule?.conditions ?? []).map((condition) => ({
    ...condition, value: Array.isArray(condition.value) ? condition.value.join('\n') : String(condition.value),
  })));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useFormRequest();
  const dialog = useRef<HTMLDialogElement>(null);
  const saving = useRef(false);
  const reject = fields.outcomeType === 'auto_reject';
  function dismiss() {
    if (saving.current) return;
    dialog.current?.close();
    close();
  }
  function changeCondition(index: number, value: ConditionDraft) {
    setConditions((current) => current.map((item, position) => position === index ? value : item));
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving.current) return;
    const parsed = conditions.map(({ field, operator, value }) => ({
      field, operator, value: operator === 'is_one_of' ? value.split('\n').map((line) => line.trim()).filter(Boolean) : value.trim(),
    }));
    if (parsed.some(({ value }) => !value.length)) { setError('Supply a value for each condition.'); return; }
    if (reject && !parsed.length) { setError('Add at least one condition to an automatic rejection rule.'); return; }
    if (!reject && fields.eligibleGroup === 'named_users'
      && (fields.eligibleUserIds?.length ?? 0) < (fields.requiredAcceptances ?? 1)) {
      setError('Select enough named reviewers for the acceptance threshold.'); return;
    }
    const body: RuleFields = {
      ...fields, conditions: parsed,
      requiredAcceptances: reject ? null : fields.requiredAcceptances,
      eligibleGroup: reject ? null : fields.eligibleGroup,
      eligibleUserIds: !reject && fields.eligibleGroup === 'named_users' ? fields.eligibleUserIds : null,
      priority: reject ? null : fields.priority,
      rejectionReason: reject ? fields.rejectionReason : null,
    };
    saving.current = true;
    const signal = request();
    setBusy(true); setError('');
    try {
      await api.saveRule(rule?.id, body, signal);
      if (!signal.aborted) {
        dialog.current?.close();
        saved();
      }
    } catch (failure) {
      if (!signal.aborted) setError(errorMessage(failure));
    } finally {
      saving.current = false;
      if (!signal.aborted) setBusy(false);
    }
  }

  return <FormModal dialog={dialog} title={rule ? 'Edit triage rule' : 'New triage rule'} saving={busy} wide
    onDismiss={dismiss} onSubmit={save} footer={<>
      {error && <p role="alert" className="notice error">{error}</p>}
      <div className="page-controls">
        <button type="button" className="secondary" disabled={busy} onClick={dismiss}>Cancel</button>
        <button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save rule'}</button>
      </div>
    </>}>
    <fieldset className="form-stack triage-form-section">
      <legend>Basic Information</legend>
      <label>Rule name<input required maxLength={255} value={fields.name} onChange={(event) => setFields({ ...fields, name: event.target.value })} /></label>
      <label>Description<textarea maxLength={1000} value={fields.description ?? ''} onChange={(event) => setFields({ ...fields, description: event.target.value })} /></label>
      <label className="check-row"><input type="checkbox" checked={fields.isEnabled} onChange={(event) => setFields({ ...fields, isEnabled: event.target.checked })} /> Enabled</label>
    </fieldset>
    <fieldset className="form-stack triage-form-section">
      <legend>Conditions</legend>
      <label>Match conditions<select value={fields.conditionLogic} onChange={(event) => setFields({ ...fields, conditionLogic: event.target.value as RuleFields['conditionLogic'] })}>
        <option value="and">All conditions</option><option value="or">Any condition</option>
      </select></label>
      {conditions.map((condition, index) => {
        const options = condition.field === 'urgency' ? URGENCY : condition.field === 'specialty' ? SPECIALTIES : [];
        return <fieldset className="form-stack" key={index}>
          <legend>Condition {index + 1}</legend>
          <div className="filters">
            <label>Field<select value={condition.field} onChange={(event) => changeCondition(index, {
              field: event.target.value as ConditionDraft['field'], operator: 'equals', value: '',
            })}>
              {Object.entries(FIELDS).map(([value, text]) => <option value={value} key={value}>{text}</option>)}
            </select></label>
            <label>Operator<select value={condition.operator} onChange={(event) => changeCondition(index, {
              ...condition, operator: event.target.value as ConditionDraft['operator'], value: '',
            })}>
              {Object.entries(OPERATORS).filter(([value]) => condition.field === 'patient_age' || !['greater_than', 'less_than'].includes(value))
                .map(([value, text]) => <option value={value} key={value}>{text}</option>)}
            </select></label>
            {options.length ? <label>Value<select required multiple={condition.operator === 'is_one_of'}
              value={condition.operator === 'is_one_of' ? condition.value.split('\n').filter(Boolean) : condition.value}
              onChange={(event) => changeCondition(index, { ...condition,
                value: Array.from(event.target.selectedOptions, (option) => option.value).join('\n'),
              })}>
              {condition.operator !== 'is_one_of' && <option value="">Choose a value</option>}
              {options.map((value) => <option value={value} key={value}>{label(value)}</option>)}
            </select></label> : condition.operator === 'is_one_of' ?
              <label>Values (one per line)<textarea required value={condition.value}
                onChange={(event) => changeCondition(index, { ...condition, value: event.target.value })} /></label> :
              <label>Value<input required type={condition.field === 'patient_age' ? 'number' : 'text'} min={0} step={1}
                value={condition.value} onChange={(event) => changeCondition(index, { ...condition, value: event.target.value })} /></label>}
          </div>
          <button type="button" className="secondary" onClick={() => setConditions((current) => current.filter((_, position) => index !== position))}>Remove condition</button>
        </fieldset>;
      })}
      <button type="button" className="secondary" onClick={() => setConditions((current) => [...current, { field: 'urgency', operator: 'equals', value: '' }])}>Add condition</button>
    </fieldset>
    <fieldset className="form-stack triage-form-section">
      <legend>Assignment</legend>
      <label>Outcome<select value={fields.outcomeType} onChange={(event) => setFields({ ...fields, outcomeType: event.target.value as RuleFields['outcomeType'] })}>
        <option value="require_acceptances">Require acceptances</option><option value="auto_reject">Reject automatically</option>
      </select></label>
      {reject ? <label>Rejection reason<textarea required maxLength={1000} value={fields.rejectionReason ?? ''}
        onChange={(event) => setFields({ ...fields, rejectionReason: event.target.value })} /></label> : <>
        <div className="filters">
          <label>Acceptances<select value={fields.requiredAcceptances ?? 1} onChange={(event) => setFields({ ...fields, requiredAcceptances: Number(event.target.value) })}>
            {[1, 2, 3].map((value) => <option key={value}>{value}</option>)}
          </select></label>
          <label>Reviewer group<select value={fields.eligibleGroup ?? 'all_clinicians'} onChange={(event) => setFields({
            ...fields, eligibleGroup: event.target.value as RuleFields['eligibleGroup'],
          })}>
            <option value="all_clinicians">All Clinicians</option><option value="all_admins">All Admins</option><option value="named_users">Named reviewers</option>
          </select></label>
          <label>Priority<select value={fields.priority ?? 'normal'} onChange={(event) => setFields({ ...fields, priority: event.target.value as RuleFields['priority'] })}>
            {['low', 'normal', 'high', 'urgent'].map((value) => <option key={value} value={value}>{label(value)}</option>)}
          </select></label>
        </div>
        {fields.eligibleGroup === 'named_users' && <Reviewers directory={reviewers} requestReviewers={requestReviewers} selected={fields.eligibleUserIds ?? []}
          set={(ids) => setFields({ ...fields, eligibleUserIds: ids })} />}
      </>}
    </fieldset>
  </FormModal>;
}

function Reviewers({ directory, requestReviewers, selected, set }: {
  directory: ReviewerDirectory; requestReviewers: () => void;
  selected: string[]; set: (ids: string[]) => void;
}) {
  useEffect(requestReviewers, [requestReviewers]);
  const { result, reload } = directory;
  if (result.type === 'failed') return <ReadError message={result.message} retry={reload} />;
  if (result.type === 'loading' || !result.value) return <Loading>Loading reviewers…</Loading>;
  const reviewers = result.value;
  return <label>Named reviewers<select multiple required value={selected}
    onChange={(event) => set(Array.from(event.target.selectedOptions, ({ value }) => value))}>
    {reviewers.map((user) => <option key={user.id} value={user.id}>{user.name} ({user.email})</option>)}
    {selected.filter((id) => !reviewers.some((user) => user.id === id)).map((id) =>
      <option key={id} value={id}>Unavailable reviewer ({id})</option>)}
  </select></label>;
}
