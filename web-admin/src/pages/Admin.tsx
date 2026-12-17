import { useEffect, useState } from 'react';
import { doc, onSnapshot } from 'firebase/firestore';
import type { Navigate } from '../data';
import {
  auditLog, merges, observations, routingRules,
} from '../data';
import { auth, db } from '../firebase';
import {
  DEPARTMENTS, ROLE_LABELS, createStaffAccount, friendlyStaffError,
  subscribeStaff, updateStaffAccess,
} from '../staff';
import type { StaffRecord, StaffRole } from '../staff';
import {
  escalateReport, shortReportId, statusLabel, useAllReports, useReport,
} from '../reports';
import type { LiveReport } from '../reports';
import Chart from '../components/Chart';
import DataTable from '../components/DataTable';
import Icon from '../components/Icon';
import MapPanel from '../components/MapPanel';
import MetricCard from '../components/MetricCard';
import StatusPill from '../components/StatusPill';
import { EvidencePhoto, Facts, GhostButton, PageHeader, Panel, PrimaryButton, Toolbar } from '../components/ui';

const go = (navigate: Navigate, page: string, id?: string) =>
  navigate({ workspace: 'admin', page, id });

const DAY_MS = 86_400_000;

/** Verified within the last 7 days (history entry, else last update). */
function verifiedThisWeek(report: LiveReport): boolean {
  if (report.status !== 'verified') return false;
  const weekAgo = Date.now() - 7 * DAY_MS;
  const at = verifiedAt(report);
  return at !== null && at.getTime() >= weekAgo;
}

/** When a report was verified (history entry, else last update). */
function verifiedAt(report: LiveReport): Date | null {
  if (report.status !== 'verified') return null;
  return [...report.history].reverse()
    .find((h) => h.status === 'verified')?.at ?? report.updatedAt;
}

/** Whole days since creation; null when createdAt is missing/pending. */
function ageInDays(report: LiveReport): number | null {
  if (!report.createdAt) return null;
  return Math.max(0, Math.floor((Date.now() - report.createdAt.getTime()) / DAY_MS));
}

function formatAge(report: LiveReport): string {
  const days = ageInDays(report);
  if (days === null) return '—';
  if (days === 0) return 'Today';
  return days === 1 ? '1 day' : `${days} days`;
}

/**
 * Complaint queue membership and priority (admin Complaints page):
 * - Escalated: status 'reopened' — the citizen/officer sent the repair
 *   back. Always High priority, listed first.
 * - Overdue: still open (status != 'verified') and created more than
 *   3 days ago. Priority is High at 7+ days old, otherwise Normal.
 */
function complaintPriority(report: LiveReport): 'High' | 'Normal' {
  if (report.status === 'reopened') return 'High';
  return (ageInDays(report) ?? 0) >= 7 ? 'High' : 'Normal';
}

function isComplaint(report: LiveReport): boolean {
  if (report.status === 'reopened') return true;
  const days = ageInDays(report);
  return report.status !== 'verified' && days !== null && days > 3;
}

function complaintSubject(report: LiveReport): string {
  const base = [report.category || 'Report', report.locality]
    .filter(Boolean).join(' · ');
  const description = report.description.trim();
  return description ? `${base} — ${description}` : base;
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear()
    && a.getMonth() === b.getMonth()
    && a.getDate() === b.getDate();
}

/**
 * Daily volume for the last 7 days (today last), zero-filled.
 * Primary = reports received that day (createdAt);
 * secondary = reports verified that day (history entry, else updatedAt).
 */
function lastSevenDaysSeries(reports: LiveReport[]) {
  const labels: string[] = [];
  const primary: number[] = [];
  const secondary: number[] = [];
  const today = new Date();
  for (let offset = 6; offset >= 0; offset -= 1) {
    const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset);
    labels.push(day.toLocaleDateString([], { day: 'numeric', month: 'short' }));
    primary.push(reports.filter((r) => r.createdAt && sameDay(r.createdAt, day)).length);
    secondary.push(reports.filter((r) => {
      if (r.status !== 'verified') return false;
      const verifiedAt = [...r.history].reverse()
        .find((h) => h.status === 'verified')?.at ?? r.updatedAt;
      return verifiedAt !== null && sameDay(verifiedAt, day);
    }).length);
  }
  return { labels, primary, secondary };
}

export function AdminOverview({ navigate }: { navigate: Navigate }) {
  const icons = ['report', 'bolt', 'copy', 'alert'];
  // Department activity is live: admins may read every report, so count
  // them per department. Any department name appearing on a report but
  // not in DEPARTMENTS is listed too, so routing typos surface here.
  const { data: allReports, error: reportsError } = useAllReports();
  const departmentNames = [
    ...DEPARTMENTS,
    ...[...new Set((allReports ?? []).map((r) => r.department).filter(Boolean))]
      .filter((name) => !(DEPARTMENTS as readonly string[]).includes(name))
      .sort(),
  ];
  const departmentActivity = departmentNames.map((name) => {
    const mine = (allReports ?? []).filter((r) => r.department === name);
    return {
      name,
      open: mine.filter((r) => r.status !== 'verified').length,
      inProgress: mine.filter((r) => r.status === 'in_progress').length,
      verifiedWeek: mine.filter(verifiedThisWeek).length,
      status: 'Active',
    };
  });
  // Live overview metrics, computed from every report (admins may read
  // them all). Definitions:
  // - Open complaints: not yet citizen-verified.
  // - AI reviews pending: status 'submitted' — received but not yet
  //   assigned/reviewed. There is no aiReview field in the model yet;
  //   when the AI review chunk lands, count from that field instead.
  // - Automatic merges: duplicates absorbed (mergedCount). Dedup does
  //   not write mergedCount yet, so this is honestly 0 until it does.
  // - Escalated complaints: status 'reopened' (citizen/officer sent the
  //   repair back).
  const reports = allReports ?? [];
  const loading = !allReports && !reportsError;
  const count = (value: number) => (loading ? '…' : value);
  const aiReviewsPending = reports.filter((r) => r.status === 'submitted').length;
  const automaticMerges = reports.reduce((sum, r) => sum + r.mergedCount, 0);
  const escalated = reports.filter((r) => r.status === 'reopened').length;
  const adminMetrics = [
    {
      label: 'Open complaints',
      value: count(reports.filter((r) => r.status !== 'verified').length),
      note: `Across ${departmentNames.length} departments`,
      strong: true,
    },
    { label: 'AI reviews pending', value: count(aiReviewsPending), note: 'Submitted, awaiting review' },
    { label: 'Automatic merges', value: count(automaticMerges), note: 'Duplicates absorbed by dedup' },
    { label: 'Escalations', value: count(escalated), note: 'Reopened after repair' },
  ];
  const activity = [
    { icon: 'bolt', title: 'AI reviews pending', note: 'Submitted, awaiting review', count: count(aiReviewsPending), page: 'ai-review' },
    { icon: 'copy', title: 'Automatic merges', note: 'Duplicates absorbed by dedup', count: count(automaticMerges), page: 'merges' },
    { icon: 'alert', title: 'Escalated complaints', note: 'Reopened after repair', count: count(escalated), page: 'complaints' },
  ];
  return (
    <>
      <PageHeader title="System overview"
        subtitle="Monitor department activity, review exceptions, and track resolution."
        action={<PrimaryButton onClick={() => go(navigate, 'analytics')}>View analytics</PrimaryButton>} />
      <div className="metric-grid">
        {adminMetrics.map((m, i) => <MetricCard key={m.label} {...m} icon={icons[i]} />)}
      </div>
      <div className="split-2-1">
        <Panel title="Reports received" subtitle="Daily volume across all departments, last 7 days">
          {reportsError && <p className="notice-error" role="alert">{reportsError}</p>}
          {loading && <p className="muted">Loading live reports…</p>}
          {allReports && <Chart {...lastSevenDaysSeries(allReports)} />}
          {allReports && allReports.length === 0 && (
            <p className="muted">No reports yet — citizen reports will appear here as they arrive.</p>
          )}
        </Panel>
        <Panel title="Review and merge activity" subtitle="Review pending items and see automatic merges">
          <ul className="activity-list">
            {activity.map((a) => (
              <li key={a.page}>
                <button type="button" onClick={() => go(navigate, a.page)}>
                  <span className="activity-icon"><Icon name={a.icon} size={18} /></span>
                  <span className="activity-text"><strong>{a.title}</strong><small>{a.note}</small></span>
                  <strong className="activity-count">{a.count}</strong>
                  <span className="chevron">›</span>
                </button>
              </li>
            ))}
          </ul>
        </Panel>
      </div>
      <Panel title="Department activity" subtitle="Live counts from all citizen reports">
        {reportsError && <p className="notice-error" role="alert">{reportsError}</p>}
        {!allReports && !reportsError && <p className="muted">Loading live reports…</p>}
        {allReports && (
          <DataTable
            columns={[
              { header: 'Department', render: (d) => <strong>{d.name}</strong> },
              { header: 'Open', render: (d) => d.open },
              { header: 'In progress', render: (d) => d.inProgress },
              { header: 'Verified this week', render: (d) => d.verifiedWeek },
              { header: 'Status', render: (d) => <StatusPill status={d.status} /> },
            ]}
            rows={departmentActivity}
            onRowClick={() => go(navigate, 'departments')} />
        )}
      </Panel>
    </>
  );
}

export function Departments() {
  // Live table: the four real departments (staff.ts DEPARTMENTS is the
  // single source of truth), officers from Firestore `users`
  // (role == 'officer', matching department), counts from all reports.
  // There is no city field in the model, so no City column is shown.
  const { data: allReports, error: reportsError } = useAllReports();
  const [members, setMembers] = useState<StaffRecord[] | null>(null);
  const [staffError, setStaffError] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  useEffect(() => subscribeStaff(
    (staff) => { setMembers(staff); setStaffError(null); },
    (error) => setStaffError(friendlyStaffError(error)),
  ), []);

  const reportsLoading = !allReports && !reportsError;
  const staffLoading = !members && !staffError;
  const rows = DEPARTMENTS.map((name) => {
    const officers = (members ?? []).filter(
      (m) => m.role === 'officer' && m.department === name,
    );
    const mine = (allReports ?? []).filter((r) => r.department === name);
    return {
      name,
      officers,
      // Open = not yet citizen-verified; verified this week uses the
      // history 'verified' entry, falling back to updatedAt.
      open: reportsLoading ? '…' : mine.filter((r) => r.status !== 'verified').length,
      verifiedWeek: reportsLoading ? '…' : mine.filter(verifiedThisWeek).length,
      status: staffLoading ? '…' : officers.length > 0 ? 'Active' : 'No officer',
    };
  });
  const query = search.trim().toLowerCase();
  const visible = rows.filter((d) => !query
    || d.name.toLowerCase().includes(query)
    || d.officers.some((o) => `${o.name} ${o.email}`.toLowerCase().includes(query)));
  const activeCount = rows.filter((d) => d.status === 'Active').length;

  return (
    <>
      <PageHeader title="Departments" subtitle="Municipal departments receiving routed Fixly reports."
        action={<PrimaryButton>Add department</PrimaryButton>} />
      <Panel title="All departments">
        <Toolbar placeholder="Search departments"
          searchValue={search} onSearchChange={setSearch} />
        {reportsError && <p className="notice-error" role="alert">{reportsError}</p>}
        {staffError && <p className="notice-error" role="alert">{staffError}</p>}
        {(reportsLoading || staffLoading) && <p className="muted">Loading live departments…</p>}
        <DataTable
          columns={[
            { header: 'Department', render: (d) => <strong>{d.name}</strong> },
            {
              header: 'Officer',
              render: (d) => {
                if (staffLoading) return '…';
                if (d.officers.length === 0) return <span className="muted">Not assigned</span>;
                const [first, ...rest] = d.officers;
                return (
                  <>
                    {first.name || first.email}
                    {rest.length > 0 && <span className="muted"> +{rest.length} more</span>}
                  </>
                );
              },
            },
            { header: 'Open', render: (d) => d.open },
            { header: 'Verified this week', render: (d) => d.verifiedWeek },
            {
              header: 'Status',
              render: (d) => (d.status === '…' ? '…' : <StatusPill status={d.status} />),
            },
          ]}
          rows={visible}
          footer={staffLoading
            ? `${rows.length} departments`
            : `${activeCount} active departments`} />
        {visible.length === 0 && (
          <p className="muted">No departments match “{search.trim()}”.</p>
        )}
      </Panel>
    </>
  );
}

export function StaffAccess({ navigate }: { navigate: Navigate }) {
  const [members, setMembers] = useState<StaffRecord[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [departmentFilter, setDepartmentFilter] = useState('All departments');
  const [showForm, setShowForm] = useState(true);

  // Create-account form state (kept on error so the admin can fix and retry).
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'officer' | 'employee'>('officer');
  const [department, setDepartment] = useState<string>(DEPARTMENTS[0]);
  const [password, setPassword] = useState('');
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);

  useEffect(() => subscribeStaff(
    (staff) => { setMembers(staff); setListError(null); },
    (error) => setListError(friendlyStaffError(error)),
  ), []);

  const visible = (members ?? []).filter((m) => {
    const matchesSearch = `${m.name} ${m.email}`.toLowerCase()
      .includes(search.trim().toLowerCase());
    const matchesDepartment = departmentFilter === 'All departments'
      || m.department === departmentFilter
      || (departmentFilter === 'Administration' && !m.department);
    return matchesSearch && matchesDepartment;
  });

  return (
    <>
      <PageHeader title="Staff & access"
        subtitle="Roles are approved by administration — never self-selected."
        action={(
          <PrimaryButton onClick={() => setShowForm((v) => !v)}>
            {showForm ? 'Hide form' : 'Create staff account'}
          </PrimaryButton>
        )} />
      {showForm && (
        <Panel title="Create staff account"
          subtitle="Creates the login and role profile. Give the person their email and temporary password; they should change it via “Forgot password” on first login.">
          <form className="form-grid" onSubmit={async (e) => {
            e.preventDefault();
            setFormError(null);
            setFormSuccess(null);
            if (password.length < 6) {
              setFormError('Temporary password must be at least 6 characters.');
              return;
            }
            setCreating(true);
            try {
              await createStaffAccount({ name, email, role, department, password });
              setFormSuccess(
                `Account created for ${name.trim()} (${email.trim().toLowerCase()}) as `
                + `${ROLE_LABELS[role]} in ${department}. Share the temporary password `
                + 'with them and ask them to change it via “Forgot password” on first login.',
              );
              setName('');
              setEmail('');
              setPassword('');
            } catch (err) {
              setFormError(friendlyStaffError(err));
            } finally {
              setCreating(false);
            }
          }}>
            <label>Full name
              <input required autoComplete="off" placeholder="Enter full name"
                disabled={creating} value={name}
                onChange={(e) => setName(e.target.value)} />
            </label>
            <label>Email
              <input type="email" required autoComplete="off"
                placeholder="Enter work email" disabled={creating}
                value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
            <label>Role
              <select disabled={creating} value={role}
                onChange={(e) => setRole(e.target.value as 'officer' | 'employee')}>
                <option value="officer">Department officer (web dashboard)</option>
                <option value="employee">Field employee (mobile app)</option>
              </select>
            </label>
            <label>Department
              <select disabled={creating} value={department}
                onChange={(e) => setDepartment(e.target.value)}>
                {DEPARTMENTS.map((d) => <option key={d} value={d}>{d}</option>)}
              </select>
            </label>
            <label>Temporary password
              <input type="text" required minLength={6} autoComplete="off"
                placeholder="At least 6 characters" disabled={creating}
                value={password} onChange={(e) => setPassword(e.target.value)} />
            </label>
            <div className="button-row">
              <button type="submit" className="btn-primary" disabled={creating}>
                {creating ? 'Creating account…' : 'Create account'}
              </button>
            </div>
            {formError && <p className="notice-error" role="alert">{formError}</p>}
            {formSuccess && <p className="notice-success" role="status">{formSuccess}</p>}
          </form>
        </Panel>
      )}
      <Panel title="Staff members">
        <div className="toolbar">
          <label className="search">
            <Icon name="search" size={17} />
            <input type="search" placeholder="Search staff" aria-label="Search staff"
              value={search} onChange={(e) => setSearch(e.target.value)} />
          </label>
          <select className="filter-btn" aria-label="Filter by department"
            value={departmentFilter}
            onChange={(e) => setDepartmentFilter(e.target.value)}>
            <option>All departments</option>
            {DEPARTMENTS.map((d) => <option key={d} value={d}>{d}</option>)}
            <option value="Administration">Administration</option>
          </select>
        </div>
        {listError && <p className="notice-error" role="alert">{listError}</p>}
        {members === null && !listError && <p className="muted">Loading staff accounts…</p>}
        {members !== null && members.length === 0 && (
          <p className="empty-state">
            No staff accounts yet. Create the first officer or employee account
            with the form above.
          </p>
        )}
        {members !== null && members.length > 0 && visible.length === 0 && (
          <p className="empty-state">No staff match this search/filter.</p>
        )}
        {visible.length > 0 && (
          <DataTable
            columns={[
              { header: 'Name', render: (m) => <strong>{m.name || '—'}</strong> },
              { header: 'Email', render: (m) => m.email || '—' },
              { header: 'Role', render: (m) => ROLE_LABELS[m.role] ?? m.role },
              { header: 'Department', render: (m) => m.department ?? 'Administration' },
              {
                header: 'Status',
                render: (m) => (
                  <StatusPill status={m.role === 'disabled' ? 'Disabled' : 'Active'} />
                ),
              },
            ]}
            rows={visible}
            onRowClick={(m) => go(navigate, 'edit-access', m.uid)}
            footer={`${visible.length} of ${members?.length ?? 0} staff members`} />
        )}
      </Panel>
    </>
  );
}

export function EditAccess({ navigate, id }: { navigate: Navigate; id?: string }) {
  const [member, setMember] = useState<StaffRecord | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [role, setRole] = useState<StaffRole>('officer');
  const [department, setDepartment] = useState<string>(DEPARTMENTS[0]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const isSelf = Boolean(id) && auth.currentUser?.uid === id;

  useEffect(() => {
    if (!id) { setMember(null); return undefined; }
    return onSnapshot(
      doc(db, 'users', id),
      (snapshot) => {
        if (!snapshot.exists()) { setMember(null); return; }
        const data = snapshot.data();
        const record: StaffRecord = {
          uid: snapshot.id,
          name: typeof data.name === 'string' ? data.name : '',
          email: typeof data.email === 'string' ? data.email : '',
          role: typeof data.role === 'string' ? data.role : '',
          department: typeof data.department === 'string' ? data.department : undefined,
        };
        setMember(record);
        setRole((['admin', 'officer', 'employee', 'disabled'].includes(record.role)
          ? record.role : 'officer') as StaffRole);
        if (record.department) setDepartment(record.department);
      },
      (err) => setLoadError(friendlyStaffError(err)),
    );
  }, [id]);

  if (member === undefined && !loadError) {
    return (
      <>
        <PageHeader title="Edit staff access" subtitle="Loading staff profile…" />
        <Panel title="Access details"><p className="muted">Loading…</p></Panel>
      </>
    );
  }
  if (!member) {
    return (
      <>
        <PageHeader title="Edit staff access" subtitle="Staff profile not found." />
        <Panel title="Access details">
          {loadError && <p className="notice-error" role="alert">{loadError}</p>}
          <p className="empty-state">
            This staff account does not exist (it may have been removed).
          </p>
          <div className="button-row">
            <GhostButton onClick={() => go(navigate, 'staff')}>Back to staff list</GhostButton>
          </div>
        </Panel>
      </>
    );
  }

  const save = async (nextRole: StaffRole) => {
    setError(null);
    setSuccess(null);
    if (isSelf && nextRole !== 'admin') {
      setError('You cannot demote or disable your own admin account.');
      return;
    }
    setSaving(true);
    try {
      await updateStaffAccess(member.uid, nextRole, department);
      setRole(nextRole);
      setSuccess(nextRole === 'disabled'
        ? `${member.name || member.email} is disabled and can no longer sign in to Fixly.`
        : `Access updated: ${ROLE_LABELS[nextRole]}`
          + (nextRole === 'admin' ? '.' : ` in ${department}.`));
    } catch (err) {
      setError(friendlyStaffError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <PageHeader title="Edit staff access"
        subtitle={`${member.name || 'Staff member'} · ${member.email}`} />
      <Panel title="Access details">
        <Facts rows={[
          ['Name', member.name || '—'],
          ['Email', member.email || '—'],
          ['Current role', ROLE_LABELS[member.role] ?? member.role],
          ['Current department', member.department ?? 'Administration'],
          ['Status', <StatusPill status={member.role === 'disabled' ? 'Disabled' : 'Active'} />],
        ]} />
        <form className="form-grid" onSubmit={(e) => { e.preventDefault(); void save(role); }}>
          <label>Role
            <select disabled={saving} value={role}
              onChange={(e) => setRole(e.target.value as StaffRole)}>
              <option value="officer">Department officer (web dashboard)</option>
              <option value="employee">Field employee (mobile app)</option>
              <option value="admin">System administrator</option>
              <option value="disabled">Disabled (no access)</option>
            </select>
          </label>
          <label>Department
            <select disabled={saving || role === 'admin'} value={department}
              onChange={(e) => setDepartment(e.target.value)}>
              {DEPARTMENTS.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          </label>
          <div className="button-row">
            <button type="submit" className="btn-primary" disabled={saving}>
              {saving ? 'Saving…' : 'Save changes'}
            </button>
            {member.role !== 'disabled' ? (
              <GhostButton onClick={() => { if (!saving) void save('disabled'); }}>
                Disable access
              </GhostButton>
            ) : (
              <GhostButton onClick={() => { if (!saving) void save(role === 'disabled' ? 'officer' : role); }}>
                Re-enable access
              </GhostButton>
            )}
            <GhostButton onClick={() => go(navigate, 'staff')}>Back to staff list</GhostButton>
          </div>
          {error && <p className="notice-error" role="alert">{error}</p>}
          {success && <p className="notice-success" role="status">{success}</p>}
        </form>
        <p className="muted">
          Disabling sets the role to “disabled”, which blocks sign-in to the
          dashboard and mobile app. The Firebase Auth login itself cannot be
          deleted from the web panel (that needs the Firebase console), and
          re-enabling here restores access with the role/department above.
          {isSelf && ' This is your own account, so it cannot be demoted or disabled.'}
        </p>
      </Panel>
    </>
  );
}

export function LocalityRouting() {
  return (
    <>
      <PageHeader title="Locality routing"
        subtitle="Category and locality decide which department receives a report."
        action={<PrimaryButton>Add routing rule</PrimaryButton>} />
      <div className="split-2-1">
        <Panel title="Routing rules">
          <DataTable
            columns={[
              { header: 'Locality', render: (r) => <strong>{r.locality}</strong> },
              { header: 'Category', render: (r) => r.category },
              { header: 'Department', render: (r) => r.department },
              { header: 'Priority', render: (r) => <StatusPill status={r.priority} /> },
              { header: 'Status', render: (r) => <StatusPill status={r.status} /> },
            ]}
            rows={routingRules} />
        </Panel>
        <Panel title="Coverage" subtitle="Lahore localities with active routing">
          <MapPanel />
        </Panel>
      </div>
    </>
  );
}

export function AiReviewQueue({ navigate }: { navigate: Navigate }) {
  return (
    <>
      <PageHeader title="AI review"
        subtitle="Above 45%: automatic department assignment. At 45% or below: two approvals required." />
      <div className="metric-grid three">
        <MetricCard label="First review" value={11} note="First decision pending" icon="report" strong />
        <MetricCard label="Second review" value={7} note="First decision recorded" icon="shield" />
        <MetricCard label="Auto-assigned today" value={42} note="AI confidence above 45%" icon="bolt" />
      </div>
      <Panel title="Observations">
        <Toolbar placeholder="Search observations" filterLabel="All review stages" />
        <DataTable
          columns={[
            { header: 'Observation', render: (o) => <strong>{o.id}</strong> },
            { header: 'AI suggestion', render: (o) => o.suggestion },
            { header: 'Confidence', render: (o) => `${o.confidence}%` },
            { header: 'Reviews', render: (o) => o.reviews },
            { header: 'Routing status', render: (o) => <StatusPill status={o.status} /> },
          ]}
          rows={observations}
          onRowClick={(o) => go(navigate, o.stage === 'second' ? 'review-second' : 'review-first', o.id)}
          footer={`${observations.length} observations shown`} />
      </Panel>
    </>
  );
}

export function AiReviewDetail({ navigate, id, stage }: {
  navigate: Navigate; id?: string; stage: 'first' | 'second';
}) {
  const obs = observations.find((o) => o.id === id)
    ?? observations.find((o) => o.stage === stage) ?? observations[0];
  const isFirst = stage === 'first';
  return (
    <>
      <PageHeader title={isFirst ? 'First AI review' : 'Second AI review'}
        subtitle={`${obs.id} · AI suggests ${obs.suggestion} in ${obs.locality} at ${obs.confidence}% confidence.`} />
      <div className="split-1-1">
        <Panel title="Observation evidence">
          <EvidencePhoto label={`${obs.captured} · ${obs.locality}`} />
        </Panel>
        <Panel title="Review decision">
          <Facts rows={[
            ['AI suggestion', obs.suggestion],
            ['Confidence', `${obs.confidence}% (threshold 45%)`],
            ['Reviews so far', obs.reviews],
            ['Captured', obs.captured],
            ['If approved', isFirst ? 'Moves to second review' : 'Assigned to Roads Department, severity score issued'],
          ]} />
          <div className="button-row">
            <PrimaryButton onClick={() => go(navigate, 'ai-review')}>
              {isFirst ? 'Approve — send to second review' : 'Approve and assign'}
            </PrimaryButton>
            <GhostButton onClick={() => go(navigate, 'ai-review')}>Reject observation</GhostButton>
          </div>
          <p className="muted">Two independent approvals are required at or below 45% confidence.</p>
        </Panel>
      </div>
    </>
  );
}

export function MergeHistory({ navigate }: { navigate: Navigate }) {
  return (
    <>
      <PageHeader title="Merge history"
        subtitle="Duplicate reports of the same issue merged into one incident (within 100 m)." />
      <Panel title="Automatic merges">
        <Toolbar placeholder="Search merged issues" filterLabel="All merges" />
        <DataTable
          columns={[
            { header: 'Merge', render: (m) => <strong>{m.id}</strong> },
            { header: 'Issue', render: (m) => m.issue },
            { header: 'Locality', render: (m) => m.locality },
            { header: 'Reports merged', render: (m) => m.reportsMerged },
            { header: 'Severity', render: (m) => `${m.severityBefore} → ${m.severityAfter}/100` },
            { header: 'When', render: (m) => m.when },
            { header: 'Status', render: (m) => <StatusPill status={m.status} /> },
          ]}
          rows={merges}
          onRowClick={(m) => go(navigate, 'merge-details', m.id)}
          footer={`${merges.length} recent merges`} />
      </Panel>
    </>
  );
}

export function MergeDetails({ navigate, id }: { navigate: Navigate; id?: string }) {
  const merge = merges.find((m) => m.id === id) ?? merges[0];
  return (
    <>
      <PageHeader title="Merged issue"
        subtitle={`${merge.issue} in ${merge.locality} — severity increased after merging.`} />
      <div className="split-1-1">
        <Panel title="Evidence">
          <EvidencePhoto label={`Merged evidence · ${merge.when}`} />
        </Panel>
        <Panel title="Merge facts">
          <Facts rows={[
            ['Merge ID', merge.id],
            ['Reports merged', merge.reportsMerged],
            ['Severity before', `${merge.severityBefore}/100`],
            ['Severity after', `${merge.severityAfter}/100`],
            ['Distance rule', 'Same category within 100 m'],
            ['Status', <StatusPill status={merge.status} />],
          ]} />
          <div className="button-row">
            <GhostButton onClick={() => go(navigate, 'merges')}>Back to merge history</GhostButton>
          </div>
        </Panel>
      </div>
    </>
  );
}

export function Complaints({ navigate }: { navigate: Navigate }) {
  // Live from every report (admins may read them all). Definitions:
  // - Escalations: status 'reopened' (repair sent back); "need action
  //   today" = reopened within the last 24 hours (history entry, else
  //   last update).
  // - Open complaints: status != 'verified'.
  // - Resolved this week: verified within 7 days; median response is
  //   the median createdAt -> verified time for those reports.
  // - Queue: escalated reports plus overdue open reports (created
  //   more than 3 days ago) — see isComplaint/complaintPriority above.
  const { data: allReports, error: reportsError } = useAllReports();
  const [search, setSearch] = useState('');
  const [priorityFilter, setPriorityFilter] = useState('All priorities');
  const reports = allReports ?? [];
  const loading = !allReports && !reportsError;
  const count = (value: number) => (loading ? '…' : value);

  const escalations = reports.filter((r) => r.status === 'reopened');
  const needActionToday = escalations.filter((r) => {
    const reopenedAt = [...r.history].reverse()
      .find((h) => h.status === 'reopened')?.at ?? r.updatedAt;
    return reopenedAt !== null && Date.now() - reopenedAt.getTime() <= DAY_MS;
  }).length;
  const open = reports.filter((r) => r.status !== 'verified');
  const openDepartments = new Set(open.map((r) => r.department).filter(Boolean)).size;
  const resolvedWeek = reports.filter(verifiedThisWeek);
  const responseDays = resolvedWeek
    .map((r) => {
      const at = verifiedAt(r);
      return at && r.createdAt
        ? (at.getTime() - r.createdAt.getTime()) / DAY_MS
        : null;
    })
    .filter((d): d is number => d !== null && d >= 0)
    .sort((a, b) => a - b);
  const medianResponse = responseDays.length === 0
    ? null
    : responseDays.length % 2 === 1
      ? responseDays[(responseDays.length - 1) / 2]
      : (responseDays[responseDays.length / 2 - 1]
        + responseDays[responseDays.length / 2]) / 2;

  const queue = reports
    .filter(isComplaint)
    .sort((a, b) => {
      // Escalated first, then oldest first within each group.
      const group = (r: LiveReport) => (r.status === 'reopened' ? 0 : 1);
      if (group(a) !== group(b)) return group(a) - group(b);
      return (a.createdAt?.getTime() ?? Number.POSITIVE_INFINITY)
        - (b.createdAt?.getTime() ?? Number.POSITIVE_INFINITY);
    });
  const query = search.trim().toLowerCase();
  const visible = queue.filter((r) => {
    const matchesSearch = !query
      || `${shortReportId(r.id)} ${r.id} ${complaintSubject(r)} ${r.department} ${r.citizenName}`
        .toLowerCase().includes(query);
    const matchesPriority = priorityFilter === 'All priorities'
      || complaintPriority(r) === priorityFilter;
    return matchesSearch && matchesPriority;
  });

  return (
    <>
      <PageHeader title="Complaints & escalations"
        subtitle="Citizen complaints about handling, and overdue cases needing action." />
      <div className="metric-grid three">
        <MetricCard label="Escalations" value={count(escalations.length)}
          note={loading ? 'Loading live reports…'
            : `${needActionToday} need action today (reopened in last 24h)`}
          icon="alert" strong />
        <MetricCard label="Open complaints" value={count(open.length)}
          note={loading ? 'Loading live reports…'
            : `Across ${openDepartments} department${openDepartments === 1 ? '' : 's'}`}
          icon="report" />
        <MetricCard label="Resolved this week" value={count(resolvedWeek.length)}
          note={loading ? 'Loading live reports…'
            : medianResponse === null
              ? 'No verified closures this week'
              : `Median response ${medianResponse.toFixed(1)} days`}
          icon="check" />
      </div>
      <Panel title="Complaint queue">
        <div className="toolbar">
          <label className="search">
            <Icon name="search" size={17} />
            <input type="search" placeholder="Search complaints" aria-label="Search complaints"
              value={search} onChange={(e) => setSearch(e.target.value)} />
          </label>
          <select className="filter-btn" aria-label="Filter by priority"
            value={priorityFilter}
            onChange={(e) => setPriorityFilter(e.target.value)}>
            <option>All priorities</option>
            <option>High</option>
            <option>Normal</option>
          </select>
        </div>
        {reportsError && <p className="notice-error" role="alert">{reportsError}</p>}
        {loading && <p className="muted">Loading live complaints…</p>}
        {allReports && (
          <DataTable
            columns={[
              { header: 'Complaint', render: (r) => <strong>{shortReportId(r.id)}</strong> },
              { header: 'Subject', render: (r) => complaintSubject(r) },
              { header: 'Department', render: (r) => r.department || '—' },
              { header: 'Age', render: (r) => formatAge(r) },
              { header: 'Priority', render: (r) => <StatusPill status={complaintPriority(r)} /> },
              {
                header: 'Status',
                render: (r) => (
                  <StatusPill status={r.status === 'reopened' ? 'Escalated' : 'Open'} />
                ),
              },
            ]}
            rows={visible}
            onRowClick={(r) => go(navigate, 'escalation', r.id)}
            footer={`${visible.length} complaint${visible.length === 1 ? '' : 's'} shown`} />
        )}
        {allReports && queue.length === 0 && (
          <p className="muted">
            No escalations or overdue complaints — reopened reports and open
            reports older than 3 days will appear here.
          </p>
        )}
        {allReports && queue.length > 0 && visible.length === 0 && (
          <p className="muted">No complaints match this search/filter.</p>
        )}
      </Panel>
    </>
  );
}

export function EscalationDetail({ navigate, id }: { navigate: Navigate; id?: string }) {
  const { data: report, error } = useReport(id);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  return (
    <>
      <PageHeader title="Escalation detail"
        subtitle={report
          ? `${shortReportId(report.id)} · ${complaintSubject(report)}`
          : 'Live report from Firestore'} />
      <Panel title="Case facts">
        {error && <p className="notice-error" role="alert">{error}</p>}
        {report === undefined && !error && <p className="muted">Loading report…</p>}
        {report === null && !error && (
          <p className="muted">This report no longer exists.</p>
        )}
        {report && (
          <>
            <Facts rows={[
              ['Department', report.department || '—'],
              ['Age', formatAge(report)],
              ['Priority', <StatusPill status={complaintPriority(report)} />],
              ['Status', <StatusPill status={report.status === 'reopened'
                ? 'Escalated' : statusLabel(report.status)} />],
              ['Citizen', report.citizenName || '—'],
              ['Locality', report.locality || '—'],
            ]} />
            <form className="form-grid single" onSubmit={async (e) => {
              e.preventDefault();
              setSaving(true);
              setSaveError(null);
              try {
                await escalateReport(
                  report,
                  auth.currentUser?.displayName
                    || auth.currentUser?.email
                    || 'Administrator',
                  note,
                );
                go(navigate, 'complaints');
              } catch {
                setSaveError('Could not record the escalation. Please try again.');
                setSaving(false);
              }
            }}>
              <label>Action note
                <textarea rows={3} placeholder="What should the department do next?"
                  value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
              {saveError && <p className="notice-error" role="alert">{saveError}</p>}
              <div className="button-row">
                <button type="submit" className="btn-primary" disabled={saving}>
                  {saving ? 'Escalating…' : 'Escalate to department officer'}
                </button>
                <GhostButton onClick={() => go(navigate, 'complaints')}>Back to complaints</GhostButton>
              </div>
            </form>
          </>
        )}
        {!report && (
          <div className="button-row">
            <GhostButton onClick={() => go(navigate, 'complaints')}>Back to complaints</GhostButton>
          </div>
        )}
      </Panel>
    </>
  );
}

export function Analytics() {
  const { data: allReports, error: reportsError } = useAllReports();
  return (
    <>
      <PageHeader title="Analytics" subtitle="System-wide reporting, review, and resolution trends." />
      <div className="metric-grid">
        <MetricCard label="Reports this week" value={398} note="Up 12% on last week" icon="report" strong />
        <MetricCard label="Auto-assignment rate" value="81%" note="Confidence above 45%" icon="bolt" />
        <MetricCard label="Duplicate merges" value={37} note="Same issue within 100 m" icon="copy" />
        <MetricCard label="Median resolution" value="3.2 days" note="Report to verified closure" icon="clock" />
      </div>
      <div className="split-2-1">
        <Panel title="Reports received" subtitle="Daily volume across all departments, last 7 days">
          {reportsError && <p className="notice-error" role="alert">{reportsError}</p>}
          {!allReports && !reportsError && <p className="muted">Loading live reports…</p>}
          {allReports && <Chart {...lastSevenDaysSeries(allReports)} />}
          {allReports && allReports.length === 0 && (
            <p className="muted">No reports yet — citizen reports will appear here as they arrive.</p>
          )}
        </Panel>
        <Panel title="By department" subtitle="Open complaints share">
          {reportsError && <p className="notice-error" role="alert">{reportsError}</p>}
          {!allReports && !reportsError && <p className="muted">Loading live reports…</p>}
          {allReports && (() => {
            // Live open counts (status != verified) per real department;
            // bar width is relative to the busiest department.
            const openByDepartment = DEPARTMENTS.map((name) => ({
              name,
              open: allReports.filter(
                (r) => r.department === name && r.status !== 'verified',
              ).length,
            }));
            const maxOpen = Math.max(...openByDepartment.map((d) => d.open), 0);
            return (
              <ul className="bar-list">
                {openByDepartment.map((d) => (
                  <li key={d.name}>
                    <span>{d.name}</span>
                    <span className="bar">
                      <span style={{ width: `${maxOpen ? (d.open / maxOpen) * 100 : 0}%` }} />
                    </span>
                    <strong>{d.open}</strong>
                  </li>
                ))}
              </ul>
            );
          })()}
        </Panel>
      </div>
    </>
  );
}

export function AuditLog() {
  return (
    <>
      <PageHeader title="Audit log" subtitle="Every automated and manual action, in order." />
      <Panel title="Recent activity">
        <Toolbar placeholder="Search audit log" filterLabel="All actors" />
        <DataTable
          columns={[
            { header: 'When', render: (a) => a.when },
            { header: 'Actor', render: (a) => <strong>{a.actor}</strong> },
            { header: 'Action', render: (a) => a.action },
            { header: 'Target', render: (a) => a.target },
          ]}
          rows={auditLog}
          footer={`${auditLog.length} entries shown`} />
      </Panel>
    </>
  );
}
