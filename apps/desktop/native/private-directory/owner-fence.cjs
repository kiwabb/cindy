'use strict';
// Experimental state machine. Not registered in Cindy and not a native handle implementation.
function makeFence({current,openPinned}) {
  if(typeof current!=='function'||typeof openPinned!=='function') throw Error('UNAVAILABLE');
  const initial=current(); if(!initial||!initial.owner||!initial.epoch) throw Error('UNAVAILABLE');
  const owner=initial.owner,epoch=initial.epoch;
  const child=openPinned(); if(!child||typeof child.write!=='function'||typeof child.close!=='function') throw Error('UNAVAILABLE');
  let revoked=false,tail=Promise.resolve(),closing;
  function check(){const live=current();if(revoked||!live||live.owner!==owner||live.epoch!==epoch)throw Error('REVOKED');}
  return {
    async write(value) {
      check();
      const task=tail.then(async()=>{check(); const result=await child.write(value);try{check()}catch{throw Error('OUTCOME_UNKNOWN')}return result});
      tail=task.catch(()=>{});return task;
    },
    revoke(){revoked=true;if(!closing) closing=tail.then(()=>child.close());return closing;}
  };
}
module.exports={makeFence};
