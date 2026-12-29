package com.example.dosebuddy.service;

import com.example.dosebuddy.model.User;
import com.example.dosebuddy.security.UserPrincipal;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

@Service
public class CaregiverAccessService {
    public enum Permission { MEDICATION_SCHEDULE, ADHERENCE_HISTORY }

    private final JdbcTemplate jdbc;

    public CaregiverAccessService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public boolean canView(User target, UserPrincipal principal, Permission permission) {
        if (target == null || principal == null) return false;
        if (target.getId().equals(principal.getUserId())) return true;
        if (!"CAREGIVER".equalsIgnoreCase(principal.getUser().getRole()) ||
                !"PATIENT".equalsIgnoreCase(target.getRole())) return false;

        String column = permission == Permission.MEDICATION_SCHEDULE
                ? "can_view_medication_schedule" : "can_view_adherence_history";
        try {
            Integer count = jdbc.queryForObject(
                    "SELECT COUNT(*) FROM caregiver_relationships WHERE caregiver_user_id=? AND patient_id=? " +
                    "AND status='ACTIVE' AND patient_consent_at IS NOT NULL AND " + column + "=1",
                    Integer.class, principal.getUserId(), target.getId());
            return count != null && count > 0;
        } catch (DataAccessException missingOrUnavailableSchema) {
            // An older Spring database without consent tables must deny access.
            return false;
        }
    }
}
