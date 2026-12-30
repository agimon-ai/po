// @scaffold-generated
import { writeContentProvenance } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';
export default defineConfig({
  entry: {
    account: 'src/exports/account.ts',
    desktopAccount: 'src/exports/desktopAccount.ts',
    phone: 'src/exports/phone.ts',
    team: 'src/exports/team.ts',
    'extensions/native': 'src/extensions/native.ts',
  },
  format: { esm: {}, cjs: { dts: false } },
  dts: true,
  exports: false,
  unbundle: true,
  onSuccess: () => {
    writeContentProvenance(import.meta.dirname);
  },
  clean: true,
});
