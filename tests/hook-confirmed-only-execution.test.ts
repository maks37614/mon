import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, FORMATION_ANALYSIS_VERSION, type Signal } from '../backend/config';
import { formationIsVisible, signalAllowsEntry } from '../backend/formationState';

test('external watching formation may be visible but must never execute',()=>{
  const now=1800000001000;
  const settings={...DEFAULT_SETTINGS,confirmedOnly:false};
  const signal={source:'hook_regular',status:'watching',exchange:'binance',
    timeframe:'1m',formation:'Double Bottom',confidence:90,
    analysisVersion:FORMATION_ANALYSIS_VERSION,candleAt:now-1000} as Signal;
  assert.equal(formationIsVisible(signal,settings,now),true);
  assert.equal(signalAllowsEntry(signal,settings,now),false);
  assert.equal(signalAllowsEntry({...signal,status:'confirmed'},settings,now),true);
  assert.equal(signalAllowsEntry({...signal,source:'hook_early',status:'confirmed'},settings,now),false);
  assert.equal(signalAllowsEntry({...signal,status:'confirmed',candleAt:now-181000},settings,now),false);
});
