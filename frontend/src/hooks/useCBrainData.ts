import { createElement, useEffect, useState } from 'react';
import { useQuery, useMutation, useAction } from 'convex/react';
import { convexApi as api } from '../lib/convexApi';
import { authClient } from '../lib/authClient';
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

export const ConvexDashboardSubscriber: React.FC<ConvexDashboardSubscriberProps> = ({
  onSnapshot,
  onUser,
  onLiveChange,
  onLoadingChange,
  onOrgChange,
}) => {
  const session = authClient.useSession();
  const [orgId, setOrgId] = useState<string>('org-default');
  const isSignedIn = Boolean(session.data?.user);

  useEffect(() => {
    onOrgChange?.(orgId);
  }, [orgId, onOrgChange]);

  const snapshot = useQuery(api.dashboard.getDashboardSnapshot, { organizationId: orgId });

  useEffect(() => {
    if (session.data?.user) {
      const u = session.data.user;
      onUser({
        id: u.id,
        email: u.email,
        display_name: u.name || u.email,
        permissions: [],
        role: 'owner',
        avatar_url: u.image || undefined,
      });
    } else if (!session.isPending) {
      setOrgId('org-default');
      onUser(null);
    }
  }, [session.data, session.isPending, onUser]);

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

  return isSignedIn ? createElement(ActiveOrgSync, { onOrgChange: setOrgId }) : null;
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
