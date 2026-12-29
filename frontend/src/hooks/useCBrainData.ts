import { createElement, Fragment, useEffect, useState } from 'react';
import { useQuery, useMutation, useAction } from 'convex/react';
import { convexApi as api } from '../lib/convexApi';
import { authClient } from '../lib/authClient';
import { isSupabaseAuthEnabled, supabase } from '../lib/supabaseClient';
import type {
  Conflict,
  KnowledgeHealth,
  MemoryData,
  WorkflowAction,
  AuditLog,
  IntegrationConnector,
  UserProfile,
} from '../types';

interface ConvexDashboardSubscriberProps {
  onSnapshot: (data: {
    health: KnowledgeHealth;
    conflicts: Conflict[];
    memory: MemoryData;
    workflows: WorkflowAction[];
    auditLogs: AuditLog[];
    integrations: IntegrationConnector[];
  }) => void;
  onUser: (user: UserProfile | null) => void;
  onLiveChange: (live: boolean) => void;
  onLoadingChange?: (loading: boolean) => void;
  onOrgChange?: (orgId: string) => void;
}

const ActiveOrgSync: React.FC<{ onOrgChange: (orgId: string) => void }> = ({ onOrgChange }) => {
  const activeOrg = authClient.useActiveOrganization();
  const orgId = activeOrg.data?.id || 'org-default';

  useEffect(() => {
    onOrgChange(orgId);
  }, [orgId, onOrgChange]);

  return null;
};

const SnapshotSync: React.FC<
  Pick<
    ConvexDashboardSubscriberProps,
    'onSnapshot' | 'onLiveChange' | 'onLoadingChange' | 'onOrgChange'
  > & { orgId: string }
> = ({ orgId, onSnapshot, onLiveChange, onLoadingChange, onOrgChange }) => {
  useEffect(() => {
    onOrgChange?.(orgId);
  }, [orgId, onOrgChange]);

  const snapshot = useQuery(api.dashboard.getDashboardSnapshot, { organizationId: orgId });

  useEffect(() => {
    if (snapshot === undefined) {
      onLoadingChange?.(true);
      return;
    }
    onLoadingChange?.(false);
    onLiveChange(true);
    onSnapshot({
      health: snapshot.knowledgeHealth as unknown as KnowledgeHealth,
      conflicts: snapshot.conflicts as unknown as Conflict[],
      memory: snapshot.memory as unknown as MemoryData,
      workflows: snapshot.workflows as unknown as WorkflowAction[],
      auditLogs: snapshot.auditLogs as unknown as AuditLog[],
      integrations: snapshot.integrations as unknown as IntegrationConnector[],
    });
  }, [snapshot, onSnapshot, onLiveChange, onLoadingChange]);

  return null;
};

const SupabaseConvexDashboardSubscriber: React.FC<ConvexDashboardSubscriberProps> = (props) => {
  const [orgId, setOrgId] = useState<string>('org-default');

  useEffect(() => {
    if (!supabase) return;
    let active = true;
    const applyUser = (user: { id: string; email?: string; user_metadata?: Record<string, unknown> } | null) => {
      if (!active) return;
      if (user) {
        const meta = user.user_metadata ?? {};
        const orgFromMeta =
          typeof meta.organization_id === 'string' && meta.organization_id.trim()
            ? meta.organization_id.trim()
            : 'org-default';
        setOrgId(orgFromMeta);
        props.onUser({
          id: user.id,
          email: user.email || '',
          display_name:
            (typeof meta.full_name === 'string' && meta.full_name) ||
            (typeof meta.name === 'string' && meta.name) ||
            user.email ||
            user.id,
          permissions: [],
          role: 'owner',
          avatar_url: typeof meta.avatar_url === 'string' ? meta.avatar_url : undefined,
        });
      } else {
        setOrgId('org-default');
        props.onUser(null);
      }
    };

    supabase.auth.getSession().then(({ data }) => {
      applyUser(data.session?.user ?? null);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      applyUser(nextSession?.user ?? null);
    });
    return () => {
      active = false;
      sub.subscription.unsubscribe();
    };
  }, [props.onUser]);

  return createElement(SnapshotSync, { ...props, orgId });
};

const BetterAuthConvexDashboardSubscriber: React.FC<ConvexDashboardSubscriberProps> = (props) => {
  const session = authClient.useSession();
  const [orgId, setOrgId] = useState<string>('org-default');
  const isSignedIn = Boolean(session.data?.user);

  useEffect(() => {
    if (session.data?.user) {
      const u = session.data.user;
      props.onUser({
        id: u.id,
        email: u.email,
        display_name: u.name || u.email,
        permissions: [],
        role: 'owner',
        avatar_url: u.image || undefined,
      });
    } else if (!session.isPending) {
      setOrgId('org-default');
      props.onUser(null);
    }
  }, [session.data, session.isPending, props.onUser]);

  return createElement(
    Fragment,
    null,
    createElement(SnapshotSync, { ...props, orgId }),
    isSignedIn ? createElement(ActiveOrgSync, { onOrgChange: setOrgId }) : null,
  );
};

export const ConvexDashboardSubscriber: React.FC<ConvexDashboardSubscriberProps> = (props) => {
  return isSupabaseAuthEnabled()
    ? createElement(SupabaseConvexDashboardSubscriber, props)
    : createElement(BetterAuthConvexDashboardSubscriber, props);
};

export function useConvexActions() {
  const approveConflict = useMutation(api.execution.approveConflict);
  const rejectConflict = useMutation(api.execution.rejectConflict);
  const seedDemoData = useMutation(api.seed.seedDemoData);
  const ingestEvent = useMutation(api.ingestion.ingestCanonicalEvent);
  const sendChatMessage = useAction(api.chat.sendMessage);
  const createChatSession = useMutation(api.chatSessions.createSession);
  const deleteChatSession = useMutation(api.chatSessions.deleteSession);

  return {
    approveConflict,
    rejectConflict,
    seedDemoData,
    ingestEvent,
    sendChatMessage,
    createChatSession,
    deleteChatSession,
  };
}
