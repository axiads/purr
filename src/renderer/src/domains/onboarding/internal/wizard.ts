/* onboarding: the setup wizard (first run, hardware, local installs). The
   wizard itself is the standalone setupView.ts module (and its pure plan,
   setupPlan.ts); this domain wires it to the providers domain and the
   settings copy, and hands the providers domain its handle (the picker's
   empty state and the failed-send message open the wizard through it). */
import type { Settings } from '../../../../../shared/settings'
import { initSetupView, type SetupView } from '../../../setupView'
import { settings, toast } from '../../../shell'
import { openSettingsPop, selectStartedEngine, setSetupViewRef, settingsViewHandle } from '../../providers'

export function initOnboarding(hooks: { onSettingsChanged: (s: Settings) => void }): SetupView {
  const setupView: SetupView = initSetupView({
    toast,
    getSettings: () => settings,
    onSettingsChanged: hooks.onSettingsChanged,
    onEngineStarted: selectStartedEngine,
    openEndpointSettings: openSettingsPop,
    // row 71 part 2: 'Use a cloud API' in the wizard's Other options opens
    // the same Connections add wizard as the picker's empty state (row 57)
    openCloudApi: () => { settingsViewHandle?.openConnectionsAdd() },
  })
  // row 49 parts 1/2: the handles the picker's empty state and the
  // failed-send message reach for
  setSetupViewRef(setupView)
  return setupView
}
