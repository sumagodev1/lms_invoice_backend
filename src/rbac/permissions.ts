/*
 * What a user may do: the catalogue of permissions, by module (PRD §3.3) and action (§3.4). A role is a set of these keys,
 * chosen on screen by the Super Admin (no code change); a user can be given more, or denied some, on their own. The Super
 * Admin role has every permission. The catalogue is served as it is (GET /permissions), so a module added here is offered for
 * every role at once. Every endpoint names the permission it needs and the server checks it (§3.6).
 */
export interface PermissionModule {
  key: string;
  label: string;
  actions: readonly { key: string; label: string }[];
}

const a = (key: string, label: string) => ({ key, label });

export const PERMISSION_MODULES = [
  { key: 'invoicing_dashboard', label: 'Invoicing Dashboard', actions: [a('view', 'View')] },
  {
    key: 'management_dashboard',
    label: 'Higher Authority Dashboard',
    /* PRD §14: each part of the dashboard is granted on its own; management gets view-only by default. */
    actions: [
      a('view', 'Open the dashboard'),
      a('view_summary', 'View financial summary cards'),
      a('view_batches', 'View batch-wise financial details'),
      a('view_programs', 'View program- and course-wise reports'),
      a('view_payments', 'View payment history'),
      a('view_quantities', 'View quantity modification history'),
      a('view_receivables', 'View upcoming receivables'),
      a('view_outstanding', 'View outstanding and overdue payments'),
      a('export', 'Export'),
    ],
  },
  {
    key: 'batches',
    label: 'Batch Management',
    actions: [
      a('view', 'View'),
      a('create', 'Create'),
      a('edit', 'Edit'),
      a('delete', 'Delete drafts'),
      a('approve', 'Approve'),
      a('cancel', 'Cancel'),
      a('view_history', 'View history'),
    ],
  },
  {
    key: 'masters',
    label: 'Programs and Courses',
    actions: [a('view', 'View'), a('create', 'Create'), a('edit', 'Edit'), a('delete', 'Delete')],
  },
  {
    key: 'financial_config',
    label: 'Financial Configuration',
    actions: [a('view', 'View'), a('configure', 'Configure'), a('activate', 'Activate and deactivate'), a('view_history', 'View history')],
  },
  { key: 'annexure_config', label: 'Annexure Configuration', actions: [a('view', 'View'), a('configure', 'Configure')] },
  {
    key: 'milestone_config',
    label: 'Milestone Configuration',
    actions: [a('view', 'View'), a('configure', 'Configure'), a('activate', 'Activate and deactivate'), a('view_history', 'View history')],
  },
  {
    key: 'verifications',
    label: 'Milestone Verification',
    actions: [
      a('view', 'View'),
      a('create', 'Submit'),
      a('approve', 'Approve'),
      a('reject', 'Reject'),
      a('mark_not_eligible', 'Mark milestones Not Eligible'),
    ],
  },
  {
    key: 'po_templates',
    label: 'PO Template Management',
    actions: [a('view', 'View'), a('configure', 'Create and edit'), a('activate', 'Activate and deactivate'), a('view_history', 'View history')],
  },
  {
    key: 'purchase_orders',
    label: 'PO Generation',
    actions: [a('view', 'View'), a('generate', 'Generate'), a('download', 'Download'), a('cancel', 'Cancel')],
  },
  {
    key: 'invoices',
    label: 'Invoice Management',
    actions: [
      a('view', 'View'),
      a('generate', 'Generate'),
      a('download', 'Download'),
      a('update_quantity', 'Update quantity'),
      /* PRD §9.5.8: above the approved quantity only with explicit authorization. */
      a('exceed_quantity', 'Exceed the approved quantity'),
      a('cancel', 'Cancel'),
      a('view_history', 'View history'),
    ],
  },
  {
    key: 'payments',
    label: 'Payment Management',
    actions: [a('view', 'View'), a('add', 'Add payment'), a('edit', 'Edit payment'), a('view_history', 'View history')],
  },
  { key: 'reports', label: 'Financial Reports', actions: [a('view', 'View'), a('export', 'Export')] },
  {
    key: 'users_roles',
    label: 'User and Role Management',
    actions: [a('view', 'View'), a('create', 'Create'), a('edit', 'Edit'), a('delete', 'Delete')],
  },
  {
    key: 'api_config',
    label: 'API Configuration',
    actions: [a('view', 'View'), a('configure', 'Configure'), a('sync', 'Run synchronization')],
  },
  { key: 'settings', label: 'Company and Invoice Settings', actions: [a('view', 'View'), a('configure', 'Configure')] },
  { key: 'audit', label: 'Audit Log', actions: [a('view', 'View'), a('export', 'Export')] },
] as const satisfies readonly PermissionModule[];

type Module = (typeof PERMISSION_MODULES)[number];
export type Permission = { [M in Module as M['key']]: `${M['key']}.${M['actions'][number]['key']}` }[Module['key']];

export const PERMISSIONS: readonly Permission[] = PERMISSION_MODULES.flatMap((m) =>
  m.actions.map((x) => `${m.key}.${x.key}` as Permission),
);
const KNOWN = new Set<string>(PERMISSIONS);
export const isPermission = (key: string): key is Permission => KNOWN.has(key);

/*
 * A user's permissions: the role's, with the user's own grants added and denials taken away (a denial wins). Keys no longer
 * in the catalogue are ignored. A role that is switched off gives nothing; the Super Admin role gives everything.
 */
export function effectivePermissions(
  role: { isSuper: boolean; isActive: boolean; permissions: string[] },
  own: { permission: string; allowed: boolean }[],
): Set<Permission> {
  if (role.isSuper && role.isActive) return new Set(PERMISSIONS);
  if (!role.isActive) return new Set();
  const result = new Set<Permission>(role.permissions.filter(isPermission));
  for (const o of own) if (o.allowed && isPermission(o.permission)) result.add(o.permission);
  for (const o of own) if (!o.allowed && isPermission(o.permission)) result.delete(o.permission);
  return result;
}
