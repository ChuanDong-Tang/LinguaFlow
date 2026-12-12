import test from 'node:test';
import assert from 'node:assert/strict';
import { ownsOriginalStoreSubscription, requireOriginalStoreSubscription, StoreUpgradeOwnershipError } from './storeUpgradePreflight';
const apple = {purchaseState:'purchased', originalTransactionIdentifierIOS:'old-chain', expirationDateIOS:2000};
test('Apple requires exact original chain and an unexpired purchased item',()=>{
 const check=(purchases:any[],expectedId:string|null='old-chain')=>ownsOriginalStoreSubscription({provider:'apple',expectedId,purchases,now:1000});
 assert.equal(check([apple]),true);
 for(const purchases of [[],[{...apple,originalTransactionIdentifierIOS:'another-chain'}],[{...apple,purchaseState:'pending'}],[{...apple,purchaseState:'unknown'}],[{...apple,expirationDateIOS:1000}],[{...apple,expirationDateIOS:null}]])assert.equal(check(purchases),false);
 assert.equal(check([apple],null),false);
});
test('Google requires exact device token, never a different or newest subscription',()=>{
 const purchases=[{purchaseState:'purchased',purchaseToken:'wrong-token'},{purchaseState:'purchased',purchaseToken:'old-token'}];
 assert.equal(ownsOriginalStoreSubscription({provider:'google_play',expectedId:'old-token',purchases}),true);
 assert.equal(ownsOriginalStoreSubscription({provider:'google_play',expectedId:'server-only-token',purchases}),false);
 assert.equal(ownsOriginalStoreSubscription({provider:'google_play',expectedId:'old-token',purchases:[{purchaseState:'pending',purchaseToken:'old-token'}]}),false);
});
test('scheduled Google reversal requires the pending token to be reported by the device',()=>{
 const purchases=[{purchaseState:'purchased',purchaseToken:'old-token',pendingPurchaseUpdateAndroid:{purchaseToken:'pending-token'}}];
 assert.equal(ownsOriginalStoreSubscription({provider:'google_play',expectedId:'pending-token',purchases,allowPendingReplacement:true}),true);
 assert.equal(ownsOriginalStoreSubscription({provider:'google_play',expectedId:'pending-token',purchases}),false);
 assert.equal(ownsOriginalStoreSubscription({provider:'google_play',expectedId:'other-pending',purchases,allowPendingReplacement:true}),false);
});
test('missing backend ID blocks before query; query errors and timeouts block before payment',async()=>{
 let queried=false,charged=false;
 for(const input of [
  {expectedId:null,query:async()=>{queried=true;return[];}},
  {expectedId:'old-token',query:async()=>{throw new Error('offline');}},
  {expectedId:'old-token',query:()=>new Promise<any[]>(()=>{}),timeoutMs:5},
  {expectedId:'old-token',query:async()=>[{purchaseState:'purchased',purchaseToken:'different-account-token'}]},
 ]){
  await assert.rejects(async()=>{await requireOriginalStoreSubscription({provider:'google_play',...input});charged=true;},StoreUpgradeOwnershipError);
 }
 assert.equal(queried,false);assert.equal(charged,false);
});
test('matching store ownership returns only the verified old token; reconnect must re-query',async()=>{
 let queries=0;
 const query=async()=>{queries++;return queries===1?[{purchaseState:'purchased',purchaseToken:'old-token'}]:[];};
 assert.equal(await requireOriginalStoreSubscription({provider:'google_play',expectedId:'old-token',query}),'old-token');
 await assert.rejects(requireOriginalStoreSubscription({provider:'google_play',expectedId:'old-token',query}),StoreUpgradeOwnershipError);
});
