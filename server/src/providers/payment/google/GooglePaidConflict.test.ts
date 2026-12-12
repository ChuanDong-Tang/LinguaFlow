import test from 'node:test';
import assert from 'node:assert/strict';
import { GooglePlayBillingService } from './GooglePlayBillingService.js';
import { AutoRenewAlreadyActiveError } from '../../../services/payment/AutoRenewService.js';
function setup() {
 const grants:any[]=[];const sources=new Set();let conflict=true;
 const order:any={id:'order',metadata:{googlePlay:{}},status:'paid'};
 const auto:any={register:async()=>{if(conflict)throw new AutoRenewAlreadyActiveError('google_play');},getCurrent:async()=>({subscription:{provider:'google_play',providerAgreementId:'old'}}),getGooglePlaySubscriptionByPurchaseToken:async()=>null,completeExternallyPaidStorePlanChange:async()=>{}};
 const svc=new GooglePlayBillingService({grantAfterPayment:async(x:any)=>{grants.push(x);const alreadyApplied=sources.has(x.sourceOrderId);sources.add(x.sourceOrderId);return{alreadyApplied};}} as any,{findOrCreatePaidExternalOrder:async()=>order,updateStatus:async(x:any)=>Object.assign(order,x)} as any,auto,undefined,{findBySourceOrderId:async()=>null} as any);
 const input:any={userId:'u',purchaseToken:'token',productId:'pro',productCode:'pro_yearly',lineItem:{autoRenewingPlan:{recurringPrice:{currencyCode:"USD",units:"50"}}},subscription:{latestOrderId:'GPA.1'},periodStart:new Date('2026-01-01'),periodEnd:new Date('2027-01-01'),source:'test',obfuscatedAccountId:'account'};
 return {svc:svc as any,input,grants,order,setConflict:(v:boolean)=>{conflict=v;}};
}
test('Google paid conflict grants, replays idempotently, and keys renewal separately',async()=>{
 const {svc,input,grants,order,setConflict}=setup();
 const first=await svc.applyInitialGooglePlayPurchase(input);assert.equal(first.alreadyApplied,false);
 assert.equal(grants[0].sourceOrderId,'google_play_iap:GPA.1');assert.equal(grants[0].syncAutoRenewBilling,false);
 assert.equal(order.metadata.googlePlay.paidAgreementConflict.existingAgreementId,'old');
 assert.equal((await svc.applyInitialGooglePlayPurchase(input)).alreadyApplied,true);
 setConflict(false);
 assert.equal((await svc.applyInitialGooglePlayPurchase(input)).alreadyApplied,true);
 input.subscription.latestOrderId='GPA.2';input.periodEnd=new Date('2028-01-01');
 assert.equal((await svc.applyInitialGooglePlayPurchase(input)).alreadyApplied,false);
 assert.equal(grants.at(-1).sourceOrderId,'google_play_iap:GPA.2');
});
test('Google conflict refund resolves last paid period without recurring row',async()=>{
 const {svc,input,order}=setup();await svc.applyInitialGooglePlayPurchase(input);
 const revoked:any[]=[];
 svc.paymentOrderRepository.findByProviderOrderId=async()=>order;
 svc.subscriptionRepository.cancelActiveBySourceOrderId=async(x:any)=>revoked.push(x);
 await svc.suspendCurrentEntitlementForPurchaseToken('token',new Date());
 assert.ok(revoked.some(x=>x.sourceOrderId==='google_play_iap:GPA.1'));
});
