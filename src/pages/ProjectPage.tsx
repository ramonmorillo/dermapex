import { PageHeader } from '../components/ui/PageHeader';
import { PENDING_PROTOCOL_LABEL, PROJECT_IDENTITY, PROJECT_INSTITUTIONAL_REFERENCE, getEthicsApprovalDateLabel } from '../constants/institutional';

export function ProjectPage() {
  return (
    <div className="page-stack">
      <PageHeader
        eyebrow="DERMAPEX · Proyecto"
        title="Marco del estudio"
        description="Datos institucionales del estudio. Los campos pendientes se completarán a partir del protocolo oficial aprobado."
      />

      <section className="card institutional-block" aria-labelledby="project-title">
        <h2 id="project-title">{PROJECT_IDENTITY.name}</h2>
        <p className="project-title">{PROJECT_IDENTITY.subtitle}</p>
        <dl className="definition-grid">
          <div className="definition-wide">
            <dt>Título de la investigación</dt>
            <dd>{PROJECT_INSTITUTIONAL_REFERENCE.projectTitle}</dd>
          </div>
          <div>
            <dt>Diseño</dt>
            <dd>Estudio prospectivo multicéntrico</dd>
          </div>
          <div>
            <dt>Versiones aprobadas</dt>
            <dd>
              Protocolo v{PROJECT_INSTITUTIONAL_REFERENCE.protocolVersion ?? '—'}
              <br />
              HIP/CI v{PROJECT_INSTITUTIONAL_REFERENCE.informedConsentVersion ?? '—'}
            </dd>
          </div>
          <div>
            <dt>Promotor</dt>
            <dd>{PROJECT_INSTITUTIONAL_REFERENCE.sponsor ?? PENDING_PROTOCOL_LABEL}</dd>
          </div>
          <div>
            <dt>Investigador principal</dt>
            <dd>{PROJECT_INSTITUTIONAL_REFERENCE.principalInvestigator ?? PENDING_PROTOCOL_LABEL}</dd>
          </div>
          <div>
            <dt>Aprobación del comité de ética</dt>
            <dd>
              {PROJECT_INSTITUTIONAL_REFERENCE.ethicsApprovalCode ? (
                <>
                  {PROJECT_INSTITUTIONAL_REFERENCE.ethicsCommittee ? <>{PROJECT_INSTITUTIONAL_REFERENCE.ethicsCommittee}<br /></> : null}
                  <span className="numeric nowrap">Código {PROJECT_INSTITUTIONAL_REFERENCE.ethicsApprovalCode}</span>
                  {getEthicsApprovalDateLabel() ? <><br /><span className="numeric">Dictamen favorable de {getEthicsApprovalDateLabel()}</span></> : null}
                </>
              ) : (
                PENDING_PROTOCOL_LABEL
              )}
            </dd>
          </div>
        </dl>
      </section>

      <section className="card" aria-labelledby="project-manual-title">
        <h2 id="project-manual-title">Manual de usuario</h2>
        <p>
          Guía paso a paso para el equipo investigador y coordinación: acceso, alta de pacientes, visitas, estratificación CMO,
          medicación, intervenciones, cuestionarios, agenda, exportación y problemas frecuentes.
        </p>
        <p>
          <a className="button-link" href={`${import.meta.env.BASE_URL}manual/index.html`} target="_blank" rel="noopener noreferrer">
            Abrir el manual de usuario
          </a>
        </p>
        <p className="help-text">Se abre en una pestaña nueva y puede imprimirse o guardarse como PDF desde el navegador.</p>
      </section>
    </div>
  );
}
