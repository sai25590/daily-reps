import type { Member, Pact } from '../pact/model';
import type { Store } from '../store/types';
import { PLANNER_PACT_ID, plannerPact, type PlannerPerson } from './model';

/** Reads the weekly planner's people and presents them to the goals code as the planner's pseudo pact. */
export class PlannerDirectory {
  constructor(private readonly store: Pick<Store, 'getPlannerPeople'>) {}

  async people(): Promise<PlannerPerson[]> {
    return (await this.store.getPlannerPeople())?.people ?? [];
  }

  /** The pseudo pact with everyone on the planner, or undefined when no one is. */
  async pact(): Promise<Pact | undefined> {
    const people = await this.people();
    return people.length ? plannerPact(people) : undefined;
  }

  /** The planner person with this phone, as a member of the pseudo pact. */
  async find(phone: string): Promise<{ pact: Pact; member: Member } | undefined> {
    const pact = await this.pact();
    const member = pact?.members.find((m) => m.phone === phone);
    return pact && member ? { pact, member } : undefined;
  }

  /** A pact by id, the planner's pseudo pact included: for links and pages that name either. */
  async resolve(id: string, getPact: (id: string) => Promise<Pact | undefined>): Promise<Pact | undefined> {
    return id === PLANNER_PACT_ID ? this.pact() : getPact(id);
  }
}
