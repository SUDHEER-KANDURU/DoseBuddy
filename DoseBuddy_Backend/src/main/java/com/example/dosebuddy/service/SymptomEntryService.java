package com.example.dosebuddy.service;

import com.example.dosebuddy.dto.SymptomEntryRequest;
import com.example.dosebuddy.model.Medication;
import com.example.dosebuddy.model.SymptomEntry;
import com.example.dosebuddy.repository.MedicationRepository;
import com.example.dosebuddy.repository.SymptomEntryRepository;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import java.time.LocalDateTime;
import java.time.DateTimeException;
import java.time.ZoneId;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Optional;

@Service
public class SymptomEntryService {
    private final SymptomEntryRepository entries;
    private final MedicationRepository medications;
    public SymptomEntryService(SymptomEntryRepository entries, MedicationRepository medications) { this.entries=entries; this.medications=medications; }

    @Transactional
    public SymptomEntry create(Long userId, SymptomEntryRequest req) {
        validate(req, true);
        checkMedication(userId, req.getMedicationId());
        SymptomEntry e = new SymptomEntry(); e.setUserId(userId); apply(e, req); return entries.save(e);
    }
    public List<SymptomEntry> list(Long userId, OffsetDateTime from, OffsetDateTime to) {
        if ((from == null) != (to == null)) throw new IllegalArgumentException("Provide both from and to dates");
        if (from != null) {
            if (!to.isAfter(from)) throw new IllegalArgumentException("The end date must be after the start date");
            if (java.time.Duration.between(from,to).toDays() > 366) throw new IllegalArgumentException("Date range cannot exceed 366 days");
            return entries.findByUserIdAndOnsetAtGreaterThanEqualAndOnsetAtLessThanOrderByOnsetAtDesc(userId,utc(from),utc(to));
        }
        return entries.findByUserIdOrderByOnsetAtDesc(userId);
    }
    @Transactional
    public Optional<SymptomEntry> update(Long id, Long userId, SymptomEntryRequest req) {
        validate(req, false);
        if (!req.hasPatchFields()) throw new IllegalArgumentException("Provide at least one field to update");
        Optional<SymptomEntry> found=entries.findByIdAndUserId(id,userId); if(found.isEmpty()) return found;
        SymptomEntry e=found.get();
        if(req.getSymptom()!=null) e.setSymptom(clean(req.getSymptom()));
        if(req.getSeverity()!=null) e.setSeverity(req.getSeverity());
        if(req.getOnsetAt()!=null) e.setOnsetAt(utc(req.getOnsetAt()));
        if(req.getDurationMinutes()!=null) e.setDurationMinutes(req.getDurationMinutes());
        if(req.getTimeZone()!=null) e.setTimeZone(normalizeTimeZone(req.getTimeZone()));
        if(req.getNotes()!=null) e.setNotes(clean(req.getNotes()));
        if(req.isMedicationIdSpecified()) {
            if(req.getMedicationId()!=null) checkMedication(userId,req.getMedicationId());
            e.setMedicationId(req.getMedicationId());
        }
        if(req.getPossibleSideEffect()!=null) e.setPossibleSideEffect(req.getPossibleSideEffect());
        if(req.getStatus()!=null) { String s=req.getStatus().toUpperCase(); e.setStatus(s); e.setResolvedAt(s.equals("RESOLVED")?LocalDateTime.now(ZoneOffset.UTC):null); }
        validateExisting(e); return Optional.of(entries.save(e));
    }
    public boolean delete(Long id, Long userId) { Optional<SymptomEntry> e=entries.findByIdAndUserId(id,userId); if(e.isEmpty()) return false; entries.delete(e.get()); return true; }
    private void validate(SymptomEntryRequest r, boolean create) {
        if(r==null) throw new IllegalArgumentException("Entry is required");
        if(create && (r.getSymptom()==null||r.getSeverity()==null||r.getOnsetAt()==null||r.getTimeZone()==null)) throw new IllegalArgumentException("Symptom, severity, onset time and time zone are required");
        if(r.getSymptom()!=null && (clean(r.getSymptom()).isBlank()||clean(r.getSymptom()).length()>120)) throw new IllegalArgumentException("Symptom must be 1–120 characters");
        if(r.getSeverity()!=null && (r.getSeverity()<1||r.getSeverity()>10)) throw new IllegalArgumentException("Severity must be between 1 and 10");
        if(r.getDurationMinutes()!=null && (r.getDurationMinutes()<1||r.getDurationMinutes()>525600)) throw new IllegalArgumentException("Duration must be between 1 minute and 365 days");
        if(r.getNotes()!=null && clean(r.getNotes()).length()>2000) throw new IllegalArgumentException("Notes cannot exceed 2000 characters");
        if(r.getTimeZone()!=null) normalizeTimeZone(r.getTimeZone());
        if(r.getStatus()!=null && !r.getStatus().equalsIgnoreCase("ONGOING")&&!r.getStatus().equalsIgnoreCase("RESOLVED")) throw new IllegalArgumentException("Status must be ongoing or resolved");
    }
    private void validateExisting(SymptomEntry e) {
        if(e.getSymptom()==null||e.getSymptom().isBlank()||e.getSymptom().length()>120||e.getSeverity()==null||e.getSeverity()<1||e.getSeverity()>10||e.getOnsetAt()==null||e.getTimeZone()==null) throw new IllegalArgumentException("Symptom, severity, onset time and time zone are required");
        validateDuration(e.getDurationMinutes()); if(e.getNotes()!=null&&e.getNotes().length()>2000) throw new IllegalArgumentException("Notes cannot exceed 2000 characters");
    }
    private void validateDuration(Integer v) { if(v!=null&&(v<1||v>525600)) throw new IllegalArgumentException("Duration must be between 1 minute and 365 days"); }
    private void checkMedication(Long userId, Long medicationId) { if(medicationId==null)return; Medication m=medications.findById(medicationId).orElseThrow(()->new IllegalArgumentException("Medication not found")); if(m.getUser()==null||!userId.equals(m.getUser().getId())) throw new IllegalArgumentException("Medication does not belong to this account"); }
    private void apply(SymptomEntry e, SymptomEntryRequest r) { e.setSymptom(clean(r.getSymptom()));e.setSeverity(r.getSeverity());e.setOnsetAt(utc(r.getOnsetAt()));e.setDurationMinutes(r.getDurationMinutes());e.setTimeZone(normalizeTimeZone(r.getTimeZone()));e.setNotes(clean(r.getNotes()));e.setMedicationId(r.getMedicationId());e.setPossibleSideEffect(Boolean.TRUE.equals(r.getPossibleSideEffect()));String s=r.getStatus()==null?"ONGOING":r.getStatus().toUpperCase();e.setStatus(s);e.setResolvedAt(s.equals("RESOLVED")?LocalDateTime.now(ZoneOffset.UTC):null); }
    private LocalDateTime utc(OffsetDateTime value) { return value.withOffsetSameInstant(ZoneOffset.UTC).toLocalDateTime(); }
    private String normalizeTimeZone(String value) {
        try {
            ZoneId zone = ZoneId.of(value);
            if (!ZoneId.getAvailableZoneIds().contains(zone.getId()) && !"UTC".equals(zone.getId())) {
                throw new IllegalArgumentException("Time zone must be a valid IANA zone");
            }
            return zone.getId();
        } catch (DateTimeException ex) {
            throw new IllegalArgumentException("Time zone must be a valid IANA zone");
        }
    }
    private String clean(String v) { return v==null?null:v.trim(); }
}
