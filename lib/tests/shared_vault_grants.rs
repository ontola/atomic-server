#![cfg(feature = "db")]
use atomic_lib::{
    agents::Agent,
    vault::shared::{Grant, PackSignature, Recipient, Role},
};
use std::collections::BTreeMap;

#[test]
fn recipients_verify_offline_writers_and_epoch_boundaries() {
    let owner = Agent::new(None).unwrap();
    let writer = Agent::new(None).unwrap();
    let reader = Agent::new(None).unwrap();
    let outsider = Agent::new(None).unwrap();
    let drive = "atomic:family";
    let owner_id = owner.subject.to_string();
    let reader_id = reader.subject.to_string();
    let writer_id = writer.subject.to_string();
    let mut members = BTreeMap::new();
    for (agent, role) in [
        (&owner, Role::Writer),
        (&writer, Role::Writer),
        (&reader, Role::Reader),
    ] {
        members.insert(
            agent.subject.to_string(),
            (role, Recipient::register(agent).unwrap()),
        );
    }
    let grant = Grant::rotate(&owner, drive, 0, &members).unwrap();
    let pack = {
        let key = grant.open(&writer, drive, &owner_id, 1).unwrap();
        PackSignature::seal(&writer, &grant, &key, b"one pack").unwrap()
    };
    for device in [
        &reader,
        &Agent::from_secret(&reader.build_secret().unwrap()).unwrap(),
    ] {
        let key = grant.open(device, drive, &owner_id, 1).unwrap();
        assert_eq!(pack.0.open(&grant, &key, &pack.1).unwrap(), b"one pack");
        assert!(PackSignature::seal(device, &grant, &key, b"reader write").is_err());
    }
    assert!(grant.open(&outsider, drive, &owner_id, 1).is_err());
    assert!(grant.verify("other-drive", &owner_id, 1).is_err());
    assert!(grant.verify(drive, &reader_id, 1).is_err());
    let mut forged = grant.clone();
    forged.roles.insert(reader_id.clone(), Role::Writer);
    assert!(forged.verify(drive, &owner_id, 1).is_err());
    members.remove(&writer_id);
    members.insert(
        outsider.subject.to_string(),
        (Role::Reader, Recipient::register(&outsider).unwrap()),
    );
    let next = Grant::rotate(&owner, drive, 1, &members).unwrap();
    let new_key = next.open(&outsider, drive, &owner_id, 2).unwrap();
    assert!(next.open(&writer, drive, &owner_id, 2).is_err());
    assert!(pack.0.open(&next, &new_key, &pack.1).is_err());
    assert!(atomic_lib::vault::envelope::open(&new_key, &pack.1).is_err());
    let old_key = grant.open(&writer, drive, &owner_id, 1).unwrap();
    let fresh = PackSignature::seal(&owner, &next, &new_key, b"new").unwrap();
    assert!(atomic_lib::vault::envelope::open(&old_key, &fresh.1).is_err());
    let mut wrong_key = Recipient::register(&outsider).unwrap();
    wrong_key.member.agent = reader_id.clone();
    members.insert(reader_id, (Role::Reader, wrong_key));
    assert!(Grant::rotate(&owner, drive, 2, &members).is_err());
}
