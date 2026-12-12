import test from 'node:test';
import assert from 'node:assert/strict';
import { registerVerifiedStoreAgreement } from './PaidStoreAgreement.js';
import { AutoRenewAlreadyActiveError, type AutoRenewService } from '../../services/payment/AutoRenewService.js';
const input = { userId: 'user', provider: 'apple' as const, providerAgreementId: 'pro-chain', productCode: 'pro_yearly' as const };
function service(error?: Error, provider = 'apple', agreement = 'plus-chain') {
  return { register: async () => { if(error) throw error; }, getCurrent: async () => ({ subscription: { provider, providerAgreementId: agreement } }) } as unknown as AutoRenewService;
}
test('already-paid separate Apple chain preserves current billing agreement', async () => {
  assert.deepEqual(await registerVerifiedStoreAgreement(service(new AutoRenewAlreadyActiveError('apple')), input), {existingAgreementId:'plus-chain'});
});
test('normal and repeated registration retain normal success', async () => {
  assert.equal(await registerVerifiedStoreAgreement(service(), input), null);
});
test('unrelated failures and other-provider conflicts fail closed', async () => {
  for (const err of [new Error('database unavailable'), new AutoRenewAlreadyActiveError('alipay')]) {
    await assert.rejects(registerVerifiedStoreAgreement(service(err), input), e => e === err);
  }
});
test('same-chain or changed-provider state is not swallowed', async () => {
  const err = new AutoRenewAlreadyActiveError('apple');
  await assert.rejects(registerVerifiedStoreAgreement(service(err,'apple','pro-chain'), input));
  await assert.rejects(registerVerifiedStoreAgreement(service(err,'alipay'), input));
});
test('Google separate paid token preserves current recurring token', async () => {
  const googleInput = {...input, provider:'google_play' as const};
  assert.deepEqual(await registerVerifiedStoreAgreement(service(new AutoRenewAlreadyActiveError('google_play'),'google_play'),googleInput),{existingAgreementId:'plus-chain'});
});
import { AutoRenewService as Service } from '../../services/payment/AutoRenewService.js';
test('paid matching target clears reservation with CAS without rewriting billing', async () => {
  const writes: any[]=[];
  const pending={id:'id',provider:'apple',pendingChangeStatus:'pending_confirmation',pendingProductCode:'pro_yearly',pendingChangeRequestedAt:new Date(),metadata:{}};
  const svc=new Service({findActiveByUserId:async()=>pending,releasePlanChangeReservation:async(x:any)=>{writes.push(x);return pending;}} as any,{} as any);
  await svc.completeExternallyPaidStorePlanChange({provider:'apple',userId:'u',productCode:'pro_yearly',transactionId:'tx'});
  assert.equal(writes.length,1);assert.equal(writes[0].pendingChangeRequestedAt,pending.pendingChangeRequestedAt);
  assert.equal(writes[0].metadata.planChangeRecovery.transactionId,'tx');
  pending.pendingProductCode='plus_yearly';
  await svc.completeExternallyPaidStorePlanChange({provider:'apple',userId:'u',productCode:'pro_yearly',transactionId:'tx'});
  assert.equal(writes.length,1);
});
