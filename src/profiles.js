/* Contract: ControlNow's SSH vault (the shared @alijvhr/ssh-vault): local encrypted profiles are usable without an account. Sync replays local profile changes when enabled. */
import { createVault } from '@alijvhr/ssh-vault';

export const {
    sealText, openText, deviceId, events, refresh, initialize, changeProfile, changeSshKey, signIn, signOut,
} = createVault({ database: 'controlnow', channel: 'controlnow-vault', selective: true });
