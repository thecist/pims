// Shared by interactive reads and subscriptions. Only host-authored SQL
// expressions may be supplied. Identity values remain bound parameters.
export const tableRights=(issuer,subject)=>`
  CROSS JOIN LATERAL (
    SELECT bool_or(g.effect='allow' AND g.permission IN ('read:view','write:view')) AS can_read,
           bool_or(g.effect='deny' AND g.permission='read:view') AS deny_read,
           bool_and(g.effect='allow') FILTER (WHERE g.permission='write:view') AS can_write
    FROM pims_grants g
    WHERE (g.table_id=t.id OR g.workspace_id=w.id) AND g.issuer=${issuer}
      AND (g.expires_at IS NULL OR g.expires_at > statement_timestamp())
      AND (g.subject=${subject} OR g.group_id IN (
        SELECT m.group_id FROM pims_group_members m JOIN pims_groups a ON a.id=m.group_id
        WHERE a.workspace_id=w.id AND m.issuer=${issuer} AND m.subject=${subject}))
  ) rights`;
export const canRead='(rights.can_read AND NOT rights.deny_read)';
