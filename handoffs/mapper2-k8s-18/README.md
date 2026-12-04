# Blinded Mapper 2 Calibration Packet

Exported 18 cases for independent Gate A (Obligation Mapping) review.
Mapper 1 decisions have been strictly redacted to preserve inter-rater blinding (Cohen's kappa & span-Jaccard).

## Instructions
For each `<caseId>/` folder:
1. Read `public/spec.numbered.txt` (pinned pre-change specification) and `evaluator/pr-files.json` (PR diff & tests).
2. Fill in `evaluator/mapping-mapper2.json` (`mapperName`, `completedAt`, `disposition`, `exclusionReason` or `obligations`).
3. Return only the completed `evaluator/mapping-mapper2.json` files.

## Included Cases
- `k8s-105908` (`KEP-2579`): [PodSecurity] Add annotations denoting the exemption reason and the enforcement policy used
- `k8s-108400` (`KEP-2644`): Support for in-tree PV Deletion protection finalizer
- `k8s-115453` (`KEP-2593`): Add integration tests for MultiCIDRRangeAllocator
- `k8s-115940` (`KEP-2926`): Allow mutating schedulingGates in the Pod template for suspended Jobs
- `k8s-116772` (`KEP-3488`): ValidatingAdmissionPolicy: fix policy object validation
- `k8s-117633` (`KEP-2307`): remove tracking annotation from validation and webhooks
- `k8s-119975` (`KEP-3157`): storage/util: move GetCurrentResourceVersionFromStorage
- `k8s-123431` (`KEP-3331`): Support multiple JWT authenticators with structured authn config
- `k8s-123640` (`KEP-3221`): Duplicate v1alpha1 AuthorizationConfiguration to v1beta1
- `k8s-128377` (`KEP-1287`): [FG:InPlacePodVerticalScaling] Implement AllocatedResources status changes for Beta
- `k8s-129661` (`KEP-4381`): DRA CEL: add missing size estimator
- `k8s-132339` (`KEP-5311`): KEP-5311 Relaxed validation for Services names
- `k8s-133276` (`KEP-5278`): KEP-5278 Stop clearing NominatedNodeName in all cases
- `k8s-142789` (`KEP-6283`): KEP-6283: use kubernetes.io/kube-apiserver-serving CTB to mount kube-apiserver trust
- `k8s-142830` (`KEP-6012`): Extend workload API validations
- `k8s-142837` (`KEP-6252`): kubelet: support hugepages in `--system-reserved` and `--kube-reserved` flags
- `k8s-143537` (`KEP-5547`): [WAS] KEP-5547: Delete Job PodGroup on suspend and recreate on resume
- `k8s-143882` (`KEP-6264`): Read storage-compressed values in every etcd3 store
