import React, { useState } from 'react';
import { AppLayout } from './components/Layout/AppLayout';
import { DocGeneratorTab } from './features/doc-generator/index';
import { SettingsTab } from './features/settings/SettingsTab';
import { OverviewTab } from './features/overview/index';
import { LocalizationTab } from './features/localization/index';
import type { TabId } from './navigation';

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<TabId>('overview');

  return (
    <AppLayout activeTab={activeTab} onTabChange={setActiveTab}>
      {activeTab === 'overview' && <OverviewTab onNavigate={setActiveTab} />}
      {/* Workflow tabs stay mounted so progress events and unsaved review edits survive tab switches. */}
      <div className={activeTab === 'doc-generator' ? 'h-full' : 'hidden'}><DocGeneratorTab /></div>
      <div className={activeTab === 'localization' ? 'h-full' : 'hidden'}><LocalizationTab /></div>
      {activeTab === 'settings' && <SettingsTab />}
    </AppLayout>
  );
};
