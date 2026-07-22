import { describeProjectRepositoryContract } from "@broker-core/test-support/repository-contracts";

import { InMemoryProjectRepository } from "./in-memory-project-repository";

describeProjectRepositoryContract(() => new InMemoryProjectRepository());
