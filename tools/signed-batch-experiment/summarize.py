from pathlib import Path
import json,statistics,hashlib,subprocess,re
ROOT=Path(__file__).resolve().parent
PHASES=['legacy-10k','batch1-10k-a','batch50-10k-a','batch50-10k-b','batch1-10k-b']
def read(p):return json.loads(p.read_text())
def main():
 rows=[];payloads=set();fixtures=set();states=set();chunks=set()
 for phase in PHASES:
  d=ROOT/'runtime'/phase;r=read(d/'results.json');w=read(d/'wire-breakdown.json');v=read(d/'verification-1.json');run=r['runs'][0]
  assert run['verifiedAfterOfflineReopen'] and v['completeFixtureEqual'] and v['offline']
  assert run['rows']==10000 and v['offlineGenesisCertificatesVerified']==r['sourceGenesisCertificatesVerified']
  payloads.add(r['payloadStreamSha256']);fixtures.add(run['fixtureSha256']);chunks.add(run['chunks'])
  states.add(v['actual']['crdtStateSha256'])
  for key in ['resources','rows','tables','projectionWithoutDerivedLastCommitSha256','searchDocsSha256','searchPostingsSha256','crdtStateSha256','versionVectorsSha256','crdtHash']:
   assert v['expected'][key]==v['actual'][key],(phase,key)
  if r['mode']!='legacy':
   assert v['offlineProofSubjects']==run['imported'] and v['offlineProofBatches']==r['batchProofCount']==run['batchProofs']
   assert v['legacyEnvelopesAbsent']
  else:assert v['expected']['envelopes']==v['actual']['envelopes']
  row={'phase':phase,'mode':r['mode'],'syncSeconds':run['nativePersistenceReturnMs']/1000,'titleSearchSeconds':run['search']['title_search_ready_ms']/1000,'wireMB':run['applicationBytesReceived']/1e6,'proofCount':run['batchProofs'],'legacyEnvelopeCount':run['signedEnvelopes'],'proofBytes':r['batchProofBytes'],'imported':run['imported'],'chunks':run['chunks'],'genesisCertificatesVerifiedOutsideTimer':v['offlineGenesisCertificatesVerified'],'signingAndFramingSeconds':r['signingAndFramingMs']/1000,'verificationSecondsExcluded':run['verificationMsExcluded']/1000,'receiverBytes':run['receiverTotalDisk']['apparentBytes']}
  host={}
  for when in ['before','after']:
   h=read(ROOT/'results'/f'host-{phase}-{when}.json')
   load=re.search(r'Load Avg: ([0-9.]+), ([0-9.]+), ([0-9.]+)',h['cpu']['stdout'])
   swap=re.search(r'used = ([0-9.]+)M',h['swap']['stdout'])
   host[when]={'loadOneMinute':float(load.group(1)),'swapMiB':float(swap.group(1))}
  row['host']=host
  rows.append(row)
 assert len(payloads)==len(fixtures)==len(states)==len(chunks)==1, 'Compared lanes differ in payload, fixture, CRDT state or chunk count'
 bymode={m:[r['syncSeconds'] for r in rows if r['mode']==m] for m in ['legacy','batch1','batch50']}
 result={'base':'f570405eb2ff14570ca26d4e91e82e5dafd338b5','rows':rows,'payloadStreamSha256':next(iter(payloads)),'fixtureSha256':next(iter(fixtures)),'batch50VsBatch1MedianRatio':statistics.median(bymode['batch50'])/statistics.median(bymode['batch1']),'allFiveRunsVerified':True,'scope':'Initial same-owner full-state attestation prototype. batch1 versus batch50 isolates grouping in this format. Legacy differs in format, historical proof semantics and proof storage compression. Shared host, two runs per experimental mode; not a production protocol or statistical latency guarantee.'}
 (ROOT/'results/summary.json').write_text(json.dumps(result,indent=2)+'\n')
 lines=['Signed batches of 50 independent resource snapshots — 2026-10-29','',result['scope'],'','Base: candidate25 '+result['base'], 'All lanes share one fresh prepared sender, exact native snapshot stream, source key, 50-entry frame boundaries, binary WebSocket transport, native import/index/flush pipeline. Native payload bytes intentionally remain duplicated in snapshots and attestations. Experimental PluginMeta proof rows are uncompressed in both batch modes; legacy retained envelopes use existing compact/compressed storage.','', 'phase | sync seconds | title search seconds | application MB | new batch signatures | original envelopes']
 for r in rows:lines.append(f'{r["phase"]} | {r["syncSeconds"]:.3f} | {r["titleSearchSeconds"]:.3f} | {r["wireMB"]:.3f} | {r["proofCount"]} | {r["legacyEnvelopeCount"]}')
 lines += ['',f'Batch50/batch1 median sync-time ratio: {result["batch50VsBatch1MedianRatio"]:.4f}. The two samples in each lane are diagnostic only.', '', 'Verification: every fixture value, native full CRDT state and version vector, table membership, fulltext postings and search results checked. Normal close/reopen verifies all inline genesis certificates, all batch member references, exact proof identities and each signed payload against stored state. Derived lastCommit and ordinary envelope identity are excluded only in experimental projection comparison because the proof format changes; full underlying CRDT state remains compared.','', 'Timing: sync runs from initial request to native LAST import/flush return. Title-search readiness follows that. Source preparation and signing/framing are outside receiver timing. Signing/framing includes decoding/hashing/scanning/encoding, not pure cryptographic signing. Offline verification is excluded. No independent physical fsync or crash-persistence test.','', 'Protocol: this is an explicit opt-in extension in a loopback harness, not compatible with existing peers. It signs full-state attestations, not ordinary historical commits. All resource identities and inline genesis certificates remain; those certificate signatures are separate from batch signatures. Native production commit authorization, tombstones and history APIs are unchanged. Capability negotiation, selective disclosure, incremental updates, divergent receivers, history integration and proof garbage collection are not implemented.','', 'Fixture SHA256: '+next(iter(fixtures)), 'Ordered subject/snapshot stream SHA256: '+next(iter(payloads))]
 lines += ['', 'Additional accounting (outside receiver timer unless stated):']
 for r in rows:lines.append(f'{r["phase"]}: signing/framing {r["signingAndFramingSeconds"]:.3f}s; offline verification {r["verificationSecondsExcluded"]:.3f}s; genesis certificates checked {r["genesisCertificatesVerifiedOutsideTimer"]}; receiver bytes {r["receiverBytes"]}; host load {r["host"]["before"]["loadOneMinute"]:.2f} -> {r["host"]["after"]["loadOneMinute"]:.2f}.')
 lines += ['', 'Validation: 2 new focused library tests and 21 existing sync-push tests passed. Three corrected 1k smoke lanes passed with identical payload order. An earlier smoke series was excluded from comparison because native exporter ordering differed across processes; the harness now persists source order and asserts complete per-subject byte hashes before every resumed run.']
 (ROOT/'results/REPORT.txt').write_text('\n'.join(lines)+'\n')
 print(json.dumps(result,indent=2))
if __name__=='__main__':main()
